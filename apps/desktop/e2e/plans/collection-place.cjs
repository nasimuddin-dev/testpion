// A GraphQL request saved in a collection: sent and introspected with what its collection and folder give (variables,
// headers, authorization), and its connection data is saved with it. An open API definition and an open dataset show the
// version a pull (here: another program) wrote, never the text of the file opened before.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { writeFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { withExpect, step } = require('../lib.cjs');

const spec = (title) => `openapi: 3.0.3\ninfo: { title: ${title}, version: "1" }\npaths:\n  /a:\n    get:\n      responses: { "200": { description: ok } }\n`;

function prepare(ws) {
  const request = { endpoint: '{{placeHost}}/graphql', query: 'subscription Tick { tick }', auth: { type: 'inherit' }, connectionParams: '{ "authorization": "{{placeToken}}" }' };
  const c = {
    schemaVersion: '1.0', id: 'e2e-place', name: 'E2E place', version: 1, updatedAt: new Date().toISOString(),
    variables: [{ key: 'placeHost', value: 'http://127.0.0.1:4010', enabled: true }, { key: 'placeToken', value: 'of-the-folder', enabled: true }],
    headers: [{ key: 'X-Place', value: 'pets', enabled: true }],
    items: [{ kind: 'folder', id: 'pl-f', name: 'E2E place folder', auth: { type: 'bearer', token: '{{placeToken}}' }, items: [{ kind: 'graphql', id: 'pl-q', name: 'E2E place query', request }] }],
  };
  writeFileSync(join(ws, 'collections', 'e2e-place.json'), JSON.stringify(c, null, 2));
  for (const d of ['datasets', 'specs']) mkdirSync(join(ws, d), { recursive: true });
  writeFileSync(join(ws, 'specs', 'e2e-place-a.yaml'), spec('First API'));
  writeFileSync(join(ws, 'specs', 'e2e-place-b.yaml'), spec('Second API'));
  writeFileSync(join(ws, 'datasets', 'e2e-place.csv'), 'id,name\n1,firstRow\n');
}

/** Another program changes a file of the workspace (a pull). */
const pulled = (folder, file, text) => [`changes-on-disk-${file}`, `main: require('node:fs').writeFileSync(require('node:path').join(home, 'ws', '${folder}', '${file}'), ${JSON.stringify(text)}); return 'written';`, false];
const H = `
  const inTree = () => vis('aside[aria-label="Collections explorer"] [data-tree-row]');
  const openRow = async (section, text) => {
    await __t.requests(); await __t.sleep(400);
    const head = inTree().find((b) => b.getAttribute('aria-expanded') === 'false' && b.textContent.trim().startsWith(section === 'specs' ? 'API definitions' : 'Datasets'));
    if (head) { head.click(); await __t.sleep(500); }
    const r = await __t.waitFor(() => inTree().find((b) => b.textContent.includes(text)), 5000);
    if (!r) return false;
    r.scrollIntoView({ block: 'center' }); r.click(); await __t.sleep(600);
    return true;
  };
  const shown = () => (window.__monaco?.editor.getEditors() ?? []).filter((e) => e.getDomNode()?.offsetParent).map((e) => e.getValue()).join('');
  const rows = () => document.querySelector('main [data-dataset-preview]')?.textContent ?? '';
`;
const s = (name, body) => step(name, body, undefined, { extra: H });
const steps = [
  s(
    'sent-with-what-it-inherits',
    `const r = await window.aps.invoke('gql.send', { request: { endpoint: '{{placeHost}}/graphql', query: '{ __typename }', auth: { type: 'inherit' } }, collectionId: 'e2e-place', requestId: 'pl-q' });
     const sent = JSON.stringify(r.prepared?.headers ?? r.response?.request?.headers ?? r).toLowerCase();
     return 'answered: ' + !!r.response?.status + ' | header: ' + /x-place/.test(sent) + ' | authorization: ' + /authorization/.test(sent);`,
  ),
  s(
    'connection-data-is-shown',
    `await __t.requests(); const r = await __t.find('E2E place query'); if (r !== 'ok') return r; await __t.sleep(800);
     const connection = vis('main [role=tab]').find((t) => /^Connection/.test(t.textContent.trim())); if (!connection) return 'NO TAB';
     connection.click(); await __t.sleep(700);
     const ed = (window.__monaco?.editor.getEditors() ?? []).filter((e) => e.getDomNode()?.offsetParent).map((e) => e.getValue());
     return 'kept: ' + ed.some((t) => /placeToken/.test(t));`,
  ),
  s(
    'the-first-definition-opens',
    `if (!(await openRow('specs', 'e2e-place-a.yaml'))) return 'NO ROW';
     return 'shows: ' + !!(await __t.waitFor(() => /First API/.test(shown()), 6000));`,
  ),
  s(
    'the-second-shows-its-own-text',
    `if (!(await openRow('specs', 'e2e-place-b.yaml'))) return 'NO ROW';
     return 'shows: ' + !!(await __t.waitFor(() => /Second API/.test(shown()), 6000)) + ' | of the first: ' + /First API/.test(shown());`,
  ),
  pulled('specs', 'e2e-place-b.yaml', spec('Pulled API')),
  s('the-definition-follows', `return 'follows: ' + !!(await __t.waitFor(() => /Pulled API/.test(shown()), 8000));`),
  s(
    'a-dataset-opens',
    `if (!(await openRow('datasets', 'e2e-place.csv'))) return 'NO ROW';
     return 'shows: ' + !!(await __t.waitFor(() => /firstRow/.test(rows()), 6000));`,
  ),
  pulled('datasets', 'e2e-place.csv', 'id,name\n1,pulledRow\n'),
  s('the-dataset-follows', `return 'follows: ' + !!(await __t.waitFor(() => /pulledRow/.test(rows()), 8000));`),
];

module.exports = withExpect(
  steps,
  {
    'sent-with-what-it-inherits': /^answered: true \| header: true \| authorization: true$/,
    'connection-data-is-shown': /^kept: true$/,
    'the-first-definition-opens': /^shows: true$/,
    'the-second-shows-its-own-text': /^shows: true \| of the first: false$/,
    'changes-on-disk-e2e-place-b.yaml': /^written$/,
    'the-definition-follows': /^follows: true$/,
    'a-dataset-opens': /^shows: true$/,
    'changes-on-disk-e2e-place.csv': /^written$/,
    'the-dataset-follows': /^follows: true$/,
  },
  { prepare },
);
