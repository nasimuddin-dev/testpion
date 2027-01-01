// Comments in a JSON body: the editor does not mark them, Beautify keeps them, and what is sent has none.
const { withExpect, step } = require('../lib.cjs');

const H = `
  const ed = () => (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent && /body/.test(e.getModel()?.uri.path ?? ''));
  const marks = () => window.__monaco.editor.getModelMarkers({ resource: ed().getModel().uri }).map((m) => m.message).join(' ; ') || 'none';
`;
const s = (name, body) => step(name, body, true, { extra: H });

const steps = [
  s(
    'comments-are-not-marked',
    `await __t.requests(); await __t.expand('Swagger Petstore (OpenAPI contract)');
     const row = await __t.waitFor(() => [...document.querySelectorAll('aside [data-tree-row]')].find((b) => b.offsetParent && b.textContent.trim().endsWith('Add a pet')), 4000);
     if (!row) return 'NO ROW';
     row.click(); await __t.sleep(1200);
     [...document.querySelectorAll('main [role=tab]')].find((t) => t.offsetParent && t.textContent.trim().startsWith('Body'))?.click();
     if (!(await __t.waitFor(() => ed(), 6000))) return 'NO EDITOR';
     ed().getModel().setValue('{ // who\\n"name": "Rex", "photoUrls": [],\\n// "status": "sold"\\n}'); await __t.sleep(2500);
     const good = marks();
     ed().getModel().setValue('{ // who\\n"name": }'); await __t.sleep(2500);
     return 'with comments: ' + good + ' | broken: ' + (marks() === 'none' ? 'NOT MARKED' : 'marked');`,
  ),
  s(
    'beautify-keeps-them',
    `ed().getModel().setValue('{ // who\\n"name":"Rex","photoUrls":[],\\n// "status": "sold"\\n}'); await __t.sleep(600);
     vis('main button').find((b) => b.textContent.trim() === 'Beautify')?.click(); await __t.sleep(600);
     return ed().getModel().getValue().split('\\n').join(' / ');`,
  ),
];

module.exports = withExpect(steps, {
  'comments-are-not-marked': /^with comments: none \| broken: marked$/,
  'beautify-keeps-them': '{ // who /   "name": "Rex", /   "photoUrls": [], /   // "status": "sold" / }',
});
