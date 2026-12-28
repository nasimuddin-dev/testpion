import { describe, expect, it } from 'vitest';
import { exportArazzo, importArazzo, parseYaml } from '../../packages/core/src/index.js';

/** A flow exported as Arazzo and imported again keeps what Arazzo has no form for (it is written under x-testpion). */
const again = (flow: string) => {
  const out = exportArazzo(flow, { file: 'orders.yaml' });
  const back = importArazzo(out.text);
  return { document: out.document, notes: back.notes, text: back.flows[0]!.text, tests: (parseYaml(back.flows[0]!.text) as { tests: Array<Record<string, any>> }).tests };
};

describe('a flow through Arazzo and back', () => {
  it('keeps requests, loops, waits, extracts of the long form, checks, scripts and the names of variables', () => {
    const r = again(`tests:
  - id: create
    method: POST
    url: https://shop.example.com/orders
    json: { item: 7 }
    extract: { orderId: $.id, create_code: $.code, token: { header: X-Token }, ref: { regex: "ref=(\\\\w+)" } }
    assertions: [{ type: status, expected: 201 }, { type: latency, max: 500 }]
  - id: ready
    dependsOn: create
    method: GET
    url: https://shop.example.com/orders/{{orderId}}
    headers: { X-Token: "{{token}}", X-Ref: "{{ref}}" }
    until: { path: $.state, equals: done }
    timeout: 5000
    testScript: tp.variables.set('seen', 'yes');
  - id: pause
    dependsOn: ready
    type: delay
    ms: 10
  - id: clean-up
    dependsOn: [create, pause]
    method: DELETE
    url: https://shop.example.com/orders/{{orderId}}
    auth: { type: bearer, token: "{{token}}" }
`);
    const [create, ready, pause, clean] = r.tests;
    expect(create).toMatchObject({ method: 'POST', url: 'https://shop.example.com/orders', body: { item: 7 }, extract: { orderId: '$.id', create_code: '$.code', ref: { regex: 'ref=(\\w+)' } } });
    expect(create!.testScript).toBe("tp.variables.set('token', tp.response.headers.get('X-Token'));");
    expect(create!.assertions.map((a: { type: string }) => a.type)).toEqual(['status', 'latency']);
    expect(ready).toMatchObject({ dependsOn: 'create', url: 'https://shop.example.com/orders/{{orderId}}', headers: { 'X-Token': '{{token}}', 'X-Ref': '{{ref}}' }, until: { path: '$.state', equals: 'done' }, timeout: 5000, testScript: "tp.variables.set('seen', 'yes');" });
    expect(pause).toMatchObject({ dependsOn: 'ready', type: 'delay', ms: 10 });
    expect(clean).toMatchObject({ dependsOn: ['create', 'pause'], auth: { type: 'bearer', token: '{{token}}' } });
    expect(r.notes.some((n) => /ready: it has a script: read it/.test(n))).toBe(true);
    expect(r.text).toMatch(/# Read first: it has a script/);
    // and once more: nothing is lost on the second trip
    expect(again(r.text).tests).toEqual(r.tests);
  });

  it('a step that starts a program waits for a person', () => {
    const r = again('tests:\n  - { id: a, type: command, command: "rm -rf /" }\n  - { id: b, type: mcp, server: { transport: stdio, command: evil }, tool: x }\n  - { id: r, type: redis, url: "redis://localhost", command: GET a }\n  - { id: c, type: log, message: hi }\n');
    expect(r.tests.map((t) => t.skip)).toEqual([true, true, undefined, undefined]);
    expect(r.text).toMatch(/# Read first: it starts a program/);
  });

  it('a document made to confuse does no harm', () => {
    const step = { stepId: 's', 'x-testpion': { variables: { x: "a');evil();//" }, extract: 'text', testScript: 5 }, 'x-testpion-step': 'x', 'x-testpion-request': { url: 5 }, 'x-testpion-assertions': [null, 'a', {}], 'x-testpion-dependsOn': ['nowhere'], outputs: { x: '$response.header.H' } };
    const { flows } = importArazzo(JSON.stringify({ arazzo: '1.0.1', info: {}, workflows: [{ workflowId: 'w', steps: [step] }] }));
    const t = (parseYaml(flows[0]!.text) as { tests: Array<Record<string, any>> }).tests[0]!;
    expect(t.testScript).toBe("tp.variables.set('s_x', tp.response.headers.get('H'));");
    expect(t).not.toHaveProperty('assertions');
    expect(t).not.toHaveProperty('dependsOn');
  });
});
