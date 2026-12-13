// OpenAPI Overlays: a document of changes applied to an API definition without editing it.
import { describe, expect, it } from 'vitest';
import { applyOverlay, loadOverlay, parseYaml } from '../../packages/core/src/index.js';

const SPEC = `openapi: 3.0.3
info:
  title: Clinic
  version: 1.0.0
servers:
  - url: https://api.clinic.example
paths:
  /pets:
    get:
      summary: List pets
      tags: [pets]
      parameters:
        - { name: limit, in: query, schema: { type: integer } }
      responses:
        '200': { description: ok }
    post:
      summary: Add a pet
      responses:
        '201': { description: created }
  /pets/{id}:
    get:
      summary: One pet
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        '200': { description: ok }
  /internal/metrics:
    get:
      summary: Metrics
      x-internal: true
      responses:
        '200': { description: ok }
`;

const apply = (overlay: string, opts?: { strict?: boolean }) => {
  const r = applyOverlay(SPEC, overlay, opts);
  return { ...r, doc: parseYaml(r.text) as any };
};

describe('an overlay applied', () => {
  it('update merges into an object, appends to a list, and remove takes nodes out, in order', () => {
    const r = apply(`overlay: 1.0.0
info: { title: Public version, version: 1.0.0 }
actions:
  - target: $.info
    description: say what this version is
    update: { description: Public operations only., contact: { email: api@clinic.example } }
  - target: $.servers
    update: { url: https://staging.clinic.example, description: Staging }
  - target: $.paths['/pets'].get
    update: { tags: [public], summary: List the pets }
  - target: $.paths.*.get.parameters
    update: [{ name: X-Trace, in: header, schema: { type: string } }]
  - target: $.paths[?(@.get && @.get['x-internal'] == true)]
    remove: true
  - target: $.paths['/pets'].get.parameters[?(@.name == 'limit')]
    remove: true
`);
    expect(r.title).toBe('Public version');
    expect(r.format).toBe('yaml');
    expect(r.actions.map((a) => `${a.action} ${a.matched}`)).toEqual(['update 1', 'update 1', 'update 1', 'update 2', 'remove 1', 'remove 1']);
    expect(r.actions[0]!.description).toBe('say what this version is');
    expect(r.warnings).toEqual([]);
    expect(r.doc.info).toEqual({ title: 'Clinic', version: '1.0.0', description: 'Public operations only.', contact: { email: 'api@clinic.example' } });
    expect(r.doc.servers.map((s: any) => s.url)).toEqual(['https://api.clinic.example', 'https://staging.clinic.example']);
    // a list in the update is appended to the list it meets; a text replaces
    expect(r.doc.paths['/pets'].get.tags).toEqual(['pets', 'public']);
    expect(r.doc.paths['/pets'].get.summary).toBe('List the pets');
    expect(r.doc.paths['/pets'].get.parameters.map((p: any) => p.name)).toEqual(['X-Trace']);
    expect(r.doc.paths['/pets/{id}'].get.parameters.map((p: any) => p.name)).toEqual(['id', 'X-Trace']);
    expect(Object.keys(r.doc.paths)).toEqual(['/pets', '/pets/{id}']);
    // what no action names is as it was
    expect(r.doc.paths['/pets'].post).toEqual({ summary: 'Add a pet', responses: { '201': { description: 'created' } } });
  });

  it('JSON in, JSON out; several items removed from one list keep their places right', () => {
    const spec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths: {},
      tags: [{ name: 'a' }, { name: 'b', 'x-drop': true }, { name: 'c' }, { name: 'd', 'x-drop': true }],
    });
    const r = applyOverlay(spec, JSON.stringify({ overlay: '1.0.0', info: { title: 'o', version: '1' }, actions: [{ target: "$.tags[?(@['x-drop'] == true)]", remove: true }] }));
    expect(r.format).toBe('json');
    expect(JSON.parse(r.text).tags).toEqual([{ name: 'a' }, { name: 'c' }]);
    expect(r.text.endsWith('}\n')).toBe(true);
  });

  it('a target that selects nothing is a warning, and an error with strict', () => {
    const overlay = `overlay: 1.0.0\ninfo: { title: o, version: '1' }\nactions:\n  - target: $.paths['/owners'].get\n    update: { summary: x }\n  - target: $.info\n    update: { version: 2.0.0 }\n`;
    const r = apply(overlay);
    expect(r.warnings).toEqual(["Action 1 changed nothing: $.paths['/owners'].get selects no node"]);
    expect(r.doc.info.version).toBe('2.0.0');
    expect(() => apply(overlay, { strict: true })).toThrow(/Action 1 changed nothing/);
  });

  it('the same overlay twice on its own result adds nothing new to an object (lists are appended again, as the specification says)', () => {
    const overlay = `overlay: 1.0.0\ninfo: { title: o, version: '1' }\nactions:\n  - target: $.info\n    update: { description: d }\n`;
    const once = applyOverlay(SPEC, overlay).text;
    expect(applyOverlay(once, overlay).text).toBe(once);
  });
});

describe('what is refused', () => {
  const o = (actions: string) => `overlay: 1.0.0\ninfo: { title: o, version: '1' }\nactions:\n${actions}`;
  it('says what is wrong with the overlay', () => {
    expect(() => loadOverlay('openapi: 3.0.0')).toThrow(/Not an overlay document/);
    expect(() => loadOverlay('overlay: 2.0.0\nactions: [{ target: $, update: {} }]')).toThrow(/Overlay version 2\.0\.0 is not supported/);
    expect(() => loadOverlay('overlay: 1.0.0')).toThrow(/has no actions/);
    expect(() => loadOverlay(o('  - update: { a: 1 }'))).toThrow(/Action 1 has no `target`/);
    expect(() => loadOverlay(o('  - target: info\n    update: { a: 1 }'))).toThrow(/must be a JSONPath that starts with \$/);
    expect(() => loadOverlay(o('  - target: $.info'))).toThrow(/Action 1 does nothing/);
    expect(() => loadOverlay(o('  - target: $.info\n    update: text'))).toThrow(/`update` is an object to merge in, or a list to append/);
    expect(() => applyOverlay('not: [valid', o('  - target: $.info\n    update: { a: 1 }'))).toThrow(/The definition is not valid YAML or JSON/);
  });

  it('a target that is a plain value, a list merged into an object, the whole document removed', () => {
    expect(() => apply(o('  - target: $.info.title\n    update: { a: 1 }'))).toThrow(/selects a value \("Clinic"\), not an object or a list: target its parent/);
    expect(() => apply(o('  - target: $.info\n    update: [a]'))).toThrow(/a list cannot be merged into an object/);
    expect(() => apply(o('  - target: $\n    remove: true'))).toThrow(/the whole document \(\$\) cannot be removed/);
  });
});

describe('what an overlay may not do', () => {
  const o = (actions: string) => `overlay: 1.0.0\ninfo: { title: o, version: '1' }\nactions:\n${actions}`;
  it('a field named __proto__ reaches no object but the one it is merged into', () => {
    // (JSON and YAML both read "__proto__" as a field of its own)
    expect(() => loadOverlay(o('  - target: $.info\n    update: { "__proto__": { polluted: yes } }'))).toThrow(/Action 1: `update` has a field named "__proto__"/);
    expect(() => loadOverlay(JSON.stringify({ overlay: '1.0.0', actions: [{ target: '$.info', update: { contact: JSON.parse('{"__proto__":{"polluted":true}}') } }] }))).toThrow(/a field named "__proto__"/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // constructor is a field name like any other: it becomes a field of the target, and nothing every object shares changes
    const r = parseYaml(apply(o('  - target: $.info\n    update: { constructor: { prototype: { polluted: true } }, toString: text }')).text) as { info: Record<string, unknown> };
    expect(Object.hasOwn(r.info, 'constructor')).toBe(true);
    expect(r.info.toString).toBe('text');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(typeof {}.toString).toBe('function');
  });

  it('a target whose filter holds a pattern that can take minutes is refused', () => {
    expect(() => loadOverlay(o('  - target: $.paths[?(@property.match(/^(a+)+$/))]\n    remove: true'))).toThrow(/Action 1: the target is refused: the pattern \^\(a\+\)\+\$ in its filter is not run, because it repeats a group/);
    // the same pattern as a text, which match() makes a regular expression of
    expect(() => loadOverlay(o("  - target: $.paths[?(@property.match('(a+)+$'))]\n    remove: true"))).toThrow(/the target is refused/);
    // a pattern that is not written out cannot be checked
    expect(() => loadOverlay(o('  - target: $.paths[?(@property.match(@.pattern))]\n    remove: true'))).toThrow(/must be written out/);
    expect(() => loadOverlay(o("  - target: $.paths[?(@property['match'](@.pattern))]\n    remove: true"))).toThrow(/a method by a computed name/);
    // what people write stays: a pattern with slashes, a path in quotes, a comparison
    const r = apply(o("  - target: $.paths[?(@property.match(/^\\/pets$/))]\n    remove: true\n  - target: $.paths['/pets/{id}'].get\n    update: { summary: One pet }"));
    expect(r.actions.map((a) => a.matched)).toEqual([1, 1]);
  });
});
