import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runCli, tempDir } from '../helpers.js';
import { jq, jqProblem, JqError, looksLikeJq } from '../../packages/shared/src/jq.js';
import { extractProblem, extractValue } from '../../packages/core/src/util/extractors.js';
import { jqValues } from '../../packages/core/src/util/jq.js';
import { runChecks } from '../../packages/core/src/eval/checks.js';

/* jq filters: the examples of jq's own manual (https://jqlang.org/manual/), what is not supported and says so, and the limits. */

const J = (s: string) => JSON.parse(s) as unknown;
const at = (filter: string, input: string) => jqValues(J(input), filter);

describe('the examples of the manual', () => {
  it.each<[string, string, string[]]>([
    ['.', '"Hello, world!"', ['"Hello, world!"']],
    ['.foo', '{"foo": 42, "bar": "less interesting data"}', ['42']],
    ['.foo', '{"notfoo": true}', ['null']],
    ['.["foo"]', '{"foo": 42}', ['42']],
    ['."a b".c', '{"a b": {"c": 1}}', ['1']],
    ['.foo?', '["foo"]', []],
    ['[.foo?]', '[1,2]', ['[]']],
    ['.[0]', '[{"name":"JSON"},{"name":"XML"}]', ['{"name":"JSON"}']],
    ['.[2:4]', '["a","b","c","d","e"]', ['["c","d"]']],
    ['.[2:4]', '"abcdefghi"', ['"cd"']],
    ['.[:3]', '["a","b","c","d","e"]', ['["a","b","c"]']],
    ['.[-2:]', '["a","b","c","d","e"]', ['["d","e"]']],
    ['.[-2]', '[1,2,3]', ['2']],
    ['.[]', '{"a": 1, "b": 1}', ['1', '1']],
    ['.foo[]', '{"foo":[1,2]}', ['1', '2']],
    ['.foo, .bar', '{"foo": 42, "bar": "x"}', ['42', '"x"']],
    ['.user, .projects[]', '{"user":"stedolan", "projects": ["jq", "wikiflow"]}', ['"stedolan"', '"jq"', '"wikiflow"']],
    ['.[] | .name', '[{"name":"JSON"},{"name":"XML"}]', ['"JSON"', '"XML"']],
    ['(. + 2) * 5', '1', ['15']],
    ['[.[] | (. * 2)]', '[1, 2, 3]', ['[2,4,6]']],
    ['{user, title: .titles[]}', '{"user":"s","titles":["A","B"]}', ['{"user":"s","title":"A"}', '{"user":"s","title":"B"}']],
    ['{(.user): .titles}', '{"user":"s","titles":["A"]}', ['{"s":["A"]}']],
    ['{"a b": 1, "x\\(1+1)": 2, @base64 "k": 3}', 'null', ['{"a b":1,"x2":2,"k":3}']],
    ['.. | .a?', '[[{"a":1}]]', ['1']],
    ['.a + null', '{"a":1}', ['1']],
    ['{a: 1} + {b: 2} + {c: 3} + {a: 42}', 'null', ['{"a":42,"b":2,"c":3}']],
    ['. - ["xml", "yaml"]', '["xml", "yaml", "json"]', ['["json"]']],
    ['10 / . * 3', '5', ['6']],
    ['. / ", "', '"a, b,c,d, e"', ['["a","b,c,d","e"]']],
    ['{"k": {"a": 1, "b": 2}} * {"k": {"a": 0,"c": 3}}', 'null', ['{"k":{"a":0,"b":2,"c":3}}']],
    ['.[] | try (1 / .) catch .', '[1,0]', ['1', '"number (1) and number (0) cannot be divided because the divisor is zero"']],
    ['.[] | length', '[[1,2], "string", {"a":2}, null, -5]', ['2', '6', '1', '0', '5']],
    ['utf8bytelength', '"\\u03bc"', ['2']],
    ['keys', '{"abc": 1, "abcd": 2, "Foo": 3}', ['["Foo","abc","abcd"]']],
    ['map(has("foo"))', '[{"foo": 42}, {}]', ['[true,false]']],
    ['.[] | in({"foo": 42})', '["foo", "bar"]', ['true', 'false']],
    ['map_values(. // empty)', '{"a": null, "b": true, "c": false}', ['{"b":true}']],
    ['map(.+1)', '[1,2,3]', ['[2,3,4]']],
    ['[path(..)]', '{"a":[{"b":1}]}', ['[[],["a"],["a",0],["a",0,"b"]]']],
    ['del(.foo)', '{"foo": 42, "bar": 9001}', ['{"bar":9001}']],
    ['del(.[1, 2])', '["foo", "bar", "baz"]', ['["foo"]']],
    ['del(.[] | select(. >= 2))', '[1,5,3,0,7]', ['[1,0]']],
    ['to_entries', '{"a": 1}', ['[{"key":"a","value":1}]']],
    ['from_entries', '[{"key":"a", "value":1}, {"name":"b","value":false}]', ['{"a":1,"b":false}']],
    ['with_entries(.key |= "KEY_" + .)', '{"a": 1, "b": 2}', ['{"KEY_a":1,"KEY_b":2}']],
    ['map(select(. >= 2))', '[1,5,3,0,7]', ['[5,3,7]']],
    ['.[] | select(.id == "second")', '[{"id": "first", "val": 1}, {"id": "second", "val": 2}]', ['{"id":"second","val":2}']],
    ['1, empty, 2', 'null', ['1', '2']],
    ['try error("\\(.)") catch .', '"error message"', ['"error message"']],
    ['try error(.) catch .', '{"code": 7}', ['{"code":7}']],
    ['[paths]', '[1,[[],{"a":2}]]', ['[[0],[1],[1,0],[1,1],[1,1,"a"]]']],
    ['[paths(type == "number")]', '[1,[[],{"a":2}]]', ['[[0],[1,1,"a"]]']],
    ['add', '["a","b","c"]', ['"abc"']],
    ['add', '[]', ['null']],
    ['any', '[true, false]', ['true']],
    ['all', '[]', ['true']],
    ['any(. > 2)', '[1,3]', ['true']],
    ['flatten', '[1, [2], [[3]]]', ['[1,2,3]']],
    ['flatten(1)', '[1, [2], [[3]]]', ['[1,2,[3]]']],
    ['[range(2; 4)]', 'null', ['[2,3]']],
    ['[range(0; 10; -1)]', 'null', ['[]']],
    ['[range(0; -5; -1)]', 'null', ['[0,-1,-2,-3,-4]']],
    ['.[] | tonumber', '[1, "1.5"]', ['1', '1.5']],
    ['.[] | tostring', '[1, "1", [1]]', ['"1"', '"1"', '"[1]"']],
    ['map(type)', '[0, false, [], {}, null, "hello"]', ['["number","boolean","array","object","null","string"]']],
    ['sort', '[8,3,null,6,"a",[1],{"a":1},true,false]', ['[null,false,true,3,6,8,"a",[1],{"a":1}]']],
    ['sort_by(.foo, .bar)', '[{"foo":4, "bar":10}, {"foo":3, "bar":20}, {"foo":2, "bar":1}, {"foo":3, "bar":10}]', ['[{"foo":2,"bar":1},{"foo":3,"bar":10},{"foo":3,"bar":20},{"foo":4,"bar":10}]']],
    ['group_by(.foo)', '[{"foo":1, "bar":10}, {"foo":3, "bar":100}, {"foo":1, "bar":1}]', ['[[{"foo":1,"bar":10},{"foo":1,"bar":1}],[{"foo":3,"bar":100}]]']],
    ['min', '[5,4,2,7]', ['2']],
    ['max_by(.foo)', '[{"foo":1, "bar":14}, {"foo":2, "bar":3}]', ['{"foo":2,"bar":3}']],
    ['unique', '[1,2,5,3,5,3,1,3]', ['[1,2,3,5]']],
    ['unique_by(length)', '["chunky", "bacon", "kitten", "cicada", "asparagus"]', ['["bacon","chunky","asparagus"]']],
    ['reverse', '[1,2,3,4]', ['[4,3,2,1]']],
    ['contains({foo: 12, bar: [{barp: 12}]})', '{"foo": 12, "bar":[1,2,{"barp":12, "blip":13}]}', ['true']],
    ['contains(["baz", "bar"])', '["foobar", "foobaz", "blarp"]', ['true']],
    ['inside("foobar")', '"bar"', ['true']],
    ['indices(", ")', '"a,b, cd, efg, hijk"', ['[3,7,12]']],
    ['indices([1,2])', '[0,1,2,1,3,1,4,2,5,1,2,6,7]', ['[1,9]']],
    ['index(","), rindex(",")', '"a,b,c"', ['1', '3']],
    ['[.[]|startswith("foo")]', '["fo", "foo", "barfoo"]', ['[false,true,false]']],
    ['[.[]|ltrimstr("foo")]', '["fo", "foobar", 1]', ['["fo","bar",1]']],
    ['trim, ltrim, rtrim', '" abc "', ['"abc"', '"abc "', '" abc"']],
    ['explode | implode', '"foo\\u00e9"', ['"fooé"']],
    ['join(", ")', '["a","b,c,d","e"]', ['"a, b,c,d, e"']],
    ['join(" ")', '["a",1,2.3,true,null,false]', ['"a 1 2.3 true  false"']],
    ['[.[]|ascii_upcase]', '["useful é"]', ['["USEFUL é"]']],
    ['[while(.<100; .*2)]', '1', ['[1,2,4,8,16,32,64]']],
    ['until(. > 100; . * 2)', '1', ['128']],
    ['recurse(if . < 3 then .+1 else empty end)', '0', ['0', '1', '2', '3']],
    ['transpose', '[[1], [2,3]]', ['[[1,2],[null,3]]']],
    ['"The input was \\(.), which is one less than \\(.+1)"', '42', ['"The input was 42, which is one less than 43"']],
    ['[.[]|tojson|fromjson]', '["foo", 1, ["a", 1]]', ['["foo",1,["a",1]]']],
    ['@html', '"This works if x < y"', ['"This works if x &lt; y"']],
    ['@sh "echo \\(.)"', '"O\'Hara\'s Ale"', ['"echo \'O\'\\\\\'\'Hara\'\\\\\'\'s Ale\'"']],
    ['@base64', '"This is a message"', ['"VGhpcyBpcyBhIG1lc3NhZ2U="']],
    ['@base64d', '"VGhpcyBpcyBhIG1lc3NhZ2U="', ['"This is a message"']],
    ['@uri "https://x.test/?q=\\(.)"', '"a b&c\'"', ['"https://x.test/?q=a%20b%26c%27"']],
    ['@csv', '[1,"a \\"b\\"",null,true]', ['"1,\\"a \\"\\"b\\"\\"\\",,true"']],
    ['fromdate', '"2015-03-05T23:51:47Z"', ['1425599507']],
    ['todate', '1425599507', ['"2015-03-05T23:51:47Z"']],
    ['. == false', 'null', ['false']],
    ['if . == 0 then "zero" elif . == 1 then "one" else "many" end', '1', ['"one"']],
    ['if . then "yes" end', 'false', ['false']],
    ['. < 5', '2', ['true']],
    ['(true, true) and (true, false)', 'null', ['true', 'false', 'true', 'false']],
    ['[true, false | not]', 'null', ['[false,true]']],
    ['(false, null, 1) // 42', 'null', ['1']],
    ['(false, null, 1) | . // 42', 'null', ['42', '42', '1']],
    ['empty // 42', 'null', ['42']],
    ['.foo // "d"', '{"foo": false}', ['"d"']],
    ['[.[] | (1 / .)?]', '[1, 0, 2]', ['[1,0.5]']],
    ['.bar as $x | .foo | . + $x', '{"foo":10, "bar":200}', ['210']],
    ['. as $i | [(.*2 | . as $i | $i), $i]', '5', ['[10,5]']],
    ['1, . as $x | $x + 1', '5', ['1', '6']],
    ['reduce .[] as $item (0; . + $item)', '[1,2,3,4,5]', ['15']],
    ['foreach .[] as $item (0; . + $item; [$item, . * 2])', '[1,2]', ['[1,2]', '[2,6]']],
    ['[limit(3; .[])], first(.[]), [last(.[])], nth(1)', '[0,1,2,3]', ['[0,1,2]', '0', '[3]', '1']],
    ['isempty(empty), isempty(.[])', '[1]', ['true', 'false']],
    ['.foo |= .+1', '{"foo": 42}', ['{"foo":43}']],
    ['.a = .b', '{"a": {"b": 10}, "b": 20}', ['{"a":20,"b":20}']],
    ['.a |= .b', '{"a": {"b": 10}, "b": 20}', ['{"a":10,"b":20}']],
    ['(.a, .b) += 1', '{"a": 1, "b": 2}', ['{"a":2,"b":3}']],
    ['(.posts[] | select(.author == "s") | .comments) += ["x"]', '{"posts":[{"author":"s","comments":[]},{"author":"t","comments":[]}]}', ['{"posts":[{"author":"s","comments":["x"]},{"author":"t","comments":[]}]}']],
    ['.[2:4] = ["x"]', '[0,1,2,3,4]', ['[0,1,"x",4]']],
    ['.a.b.c = 1', 'null', ['{"a":{"b":{"c":1}}}']],
    ['(.. | select(type == "boolean")) |= not', '[true, {"a": false}]', ['[false,{"a":true}]']],
    ['walk(if type == "array" then sort else . end)', '[[4, 1], [3]]', ['[[1,4],[3]]'].map(() => '[[1,4],[3]]')],
    ['test("foo"), test("FOO"; "i")', '"foo"', ['true', 'true']],
    ['match("(abc)+"; "g") | [.offset, .length, .string]', '"abc abcabc"', ['[0,3,"abc"]', '[4,6,"abcabc"]']],
    ['capture("(?<a>[a-z]+)-(?<n>[0-9]+)")', '"xyzzy-14"', ['{"a":"xyzzy","n":"14"}']],
    ['[scan("c")], [scan("(a+)(b+)")]', '"abcdefabc"', ['["c","c"]', '[["a","b"],["a","b"]]']],
    ['sub("[^a-z]*(?<x>[a-z]+)"; "Z\\(.x)"), gsub("[a-z]"; "-")', '"123abc456def"', ['"Zabc456def"', '"123---456---"']],
    ['.[-1:] , .[1:][0]', '[1,2,3]', ['[3]', '2']],
    ['.a.b?.c, (.x | .y)', '{"a":{"b":{"c":1}}}', ['1', 'null']],
    ['-1 - -2, 7 % 3, -7 % 3', 'null', ['1', '1', '-1']],
    ['.a # the end\n| . + 1', '{"a":1}', ['2']],
    ['{a, "b", $__x: 1}'.replace(', $__x: 1', ''), '{"a":1,"b":2}', ['{"a":1,"b":2}']],
    ['1 as $x | {$x, y: $x | . + 1}', 'null', ['{"x":1,"y":2}']],
  ])('%s on %s', (filter, input, wanted) => {
    expect(at(filter, input).map((v) => JSON.stringify(v))).toEqual(wanted.map((w) => JSON.stringify(J(w))));
  });
});

describe('what goes wrong is said', () => {
  it.each([
    ['.a | ', /A filter expected at the end/],
    ['.a[', /A filter expected/],
    ['{a:1', /"}" expected/],
    ['nope', /There is no function "nope"/],
    ['split', /split takes 1 argument, not 0/],
    ['def f: 1; f', /own functions \(def\)/],
    ['env', /env is not supported/],
    ['$ENV.PATH', /\$ENV is not supported/],
    ['. as [$a] | $a', /name one variable/],
    ['"abc', /does not end/],
    ['if . then 1', /"end" expected/],
    ['constructor', /There is no function/],
    ['.a )', /Not understood at "\)"/],
    ['('.repeat(9000), /nested too deeply|A filter expected/],
    ['.'.repeat(10_001), /at most 10000/],
  ])('%s', (filter, why) => expect(jqProblem(filter)).toMatch(why));
  it.each([
    ['.a', '[1]', /Cannot index array with "a"/],
    ['.[]', '5', /Cannot iterate over number \(5\)/],
    ['$x', 'null', /\$x is not defined/],
    ['{} + 1', 'null', /object \(\{\}\) and number \(1\) cannot be added/],
    ['test("(a+)+$")', '"aaaa"', /refused|minutes|pattern/i],
  ])('%s on %s', (filter, input, why) => expect(() => at(filter, input)).toThrow(why));
});

describe('a filter cannot do harm', () => {
  it.each(['[range(1e12)]', 'def', 'until(false; .)', '[recurse(.)]', 'reduce range(1e9) as $i (0; . + 1)', '"x" * 1e9', 'reduce range(60) as $i ("xx"; . + .)', 'reduce range(60) as $i ([1]; . + .)', '.[1e9] = 1', 'try until(false; .) catch 1'])('%s ends soon, with an error', (filter) => {
    const t0 = performance.now();
    expect(() => jq(filter, null)).toThrow(JqError);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
  it('no prototype is read or changed, and the input stays as it is', () => {
    const input = J('{"a":{"b":1},"list":[3,1,2]}');
    const before = JSON.stringify(input);
    expect(jq('.constructor, .__proto__, .toString', input)).toEqual([null, null, null]);
    const made = jq('.["__proto__"] = {"polluted": 1} | {("__proto__"): {"polluted": 1}}', {})[0] as object;
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
    expect((made as { polluted?: number }).polluted).toBeUndefined();
    expect(Object.keys(made)).toEqual(['__proto__']);
    jq('.a.b = 2 | del(.list[0]) | .list |= sort', input);
    expect(JSON.stringify(input)).toBe(before);
  });
  it('without a guarded matcher a regular expression does not run', () => {
    expect(() => jq('test("a")', 'a')).toThrow(/use contains, startswith or endswith/);
  });
  it('a big answer is quick', () => {
    const items = Array.from({ length: 50_000 }, (_, i) => ({ id: i, name: `n${i}`, tags: ['a', 'b'] }));
    const t0 = performance.now();
    expect(jq('.items[] | select(.id % 1000 == 0) | .name', { items })).toHaveLength(50);
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

describe('jq or JSONPath, as typed in the filter of an answer', () => {
  it.each(['.', '.items[].name', '.items | length', '[.items[].id]', '{a: .b}', 'map(.id)', 'keys[0] | .', '.["a b"]', '.. | .id?', '."a"'])('%s is jq', (f) => expect(looksLikeJq(f)).toBe(true));
  it.each(['', '$.items[*].name', '$..id', 'items[*].name', '.items[*].name', '..name', '..*', 'items', '$.a[?(@.x || @.y)]', 'items[?(@.x|@.y)]', '[0].name', 'length', 'mymap(x)'])('%s is not', (f) => expect(looksLikeJq(f)).toBe(false));
});

describe('in tests', () => {
  const body = { items: [{ name: 'Rex', price: 12 }, { name: 'Tom', price: 30 }], none: [] };
  const src = { status: 200, headers: [] as Array<[string, string]>, body, text: JSON.stringify(body) };
  it('extract: the first value, one of several, or all', () => {
    expect(extractValue({ jq: '.items[] | select(.price > 20) | .name' }, src)).toBe('Tom');
    expect(extractValue({ jq: '.items[].name', match: 'all' }, src)).toEqual(['Rex', 'Tom']);
    expect(extractValue({ jq: '.items[].name', match: 2 }, src)).toBe('Tom');
    expect(extractValue({ jq: '[.items[].price]' }, src)).toEqual([12, 30]);
    expect(extractValue({ jq: '.nope', default: 'd' }, src)).toBe('d');
    expect(extractValue({ jq: '.items.x', default: 'd' }, src)).toBe('d');
    expect(extractProblem('t', { jq: '.items[' })).toMatch(/not a jq filter/);
    expect(extractProblem('t', { jq: '.items' })).toBeUndefined();
  });
  it('check: there, equal, or a condition', async () => {
    const run = async (cfg: Record<string, unknown>) => (await runChecks([{ type: 'jq', ...cfg } as never], { status: 200, headers: [], body, text: src.text, latencyMs: 1 } as never))[0]!;
    expect(await run({ path: '.items | length', expected: 2 })).toMatchObject({ passed: true });
    expect(await run({ path: '.items[].name', expected: ['Rex', 'Tom'] })).toMatchObject({ passed: true });
    expect(await run({ path: '.items | length > 1' })).toMatchObject({ passed: true });
    expect(await run({ path: '.items | length > 5' })).toMatchObject({ passed: false, message: '.items | length > 5 is false' });
    expect(await run({ path: '.items[0].name' })).toMatchObject({ passed: true });
    expect(await run({ path: '.nope' })).toMatchObject({ passed: false, message: '.nope not found' });
    expect(await run({ path: '.none' })).toMatchObject({ passed: false });
    expect(await run({ path: '.items[' })).toMatchObject({ passed: false });
  });
});

describe('testpion send --jq', () => {
  const tmp = tempDir('tp-send-jq-');
  let server: Server;
  let url = '';
  let asked = 0;
  beforeAll(async () => {
    server = createServer((q, r) => {
      asked++;
      r.setHeader('content-type', 'application/json');
      r.end(q.url === '/text' ? 'plain' : '{"items":[{"name":"Rex"},{"name":"Tom"}]}');
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
    tmp.cleanup();
  });
  const send = (path: string, ...args: string[]) => runCli(['send', `${url}${path}`, ...args], { cwd: tmp.dir, home: tmp.dir });
  it('prints what the filter finds: texts as they are, the rest as JSON; with --json as `result`', async () => {
    const [plain, json] = await Promise.all([send('/', '--jq', '.items[].name, (.items | length)'), send('/', '--jq', '.items[0]', '--json')]);
    expect(plain.out, plain.err).toBe('Rex\nTom\n2\n');
    const data = JSON.parse(json.out).data as { result: unknown; body?: unknown };
    expect(data.result).toEqual([{ name: 'Rex' }]);
    expect(data.body).toBeUndefined();
  });
  it('a filter that cannot be read is told before anything is sent; a body that is not JSON after', async () => {
    asked = 0;
    const [wrong, both] = await Promise.all([send('/', '--jq', '.items['), send('/', '--jq', '.', '--out', 'x.json')]);
    expect([wrong.status, both.status, asked]).toEqual([2, 2, 0]);
    const text = await send('/text', '--jq', '.');
    expect(text.status).toBe(3);
    expect(text.err).toMatch(/not JSON/);
  });
});
