// The link of a Scalar API reference page in the Import dialog: the definition behind the page is found and previewed as an
// OpenAPI link is, and imports as a collection with its requests.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect } = require('../lib.cjs');

const step = (name, body) => [
  name,
  `(async () => {
    const dlg = () => document.querySelector('[role=dialog]');
    const btn = (re) => [...document.querySelectorAll('[role=dialog] button')].find((b) => re.test(b.textContent.trim()) && b.getClientRects().length);
    const names = async () => (await window.aps.invoke('col.list')).map((c) => c.name);
    const type = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    ${body}
  })()`,
];

const steps = [
  step(
    'the-dialog-takes-a-link',
    `await __t.requests();
     document.querySelector('[aria-label^="Import (OpenAPI"]').click();
     const field = await __t.waitFor(() => dlg()?.querySelector('[aria-label="Link to import"]'), 3000);
     if (!field) return 'NO LINK FIELD';
     const mentions = /Scalar page/.test(field.placeholder);
     const off = btn(/^Preview link$/)?.disabled;
     type(field, 'http://127.0.0.1:4010/scalar');
     const on = await __t.waitFor(() => btn(/^Preview link$/)?.disabled === false, 2000);
     return 'placeholder names it: ' + mentions + ' | off without a link: ' + off + ' | on with one: ' + !!on;`,
  ),
  step(
    'the-page-is-previewed',
    `const before = await names();
     await __t.real.click(btn(/^Preview link$/));
     const plan = await __t.waitFor(() => document.querySelector('[data-import-plan]'), 8000);
     if (!plan) return 'NO PREVIEW';
     const text = plan.textContent.replace(/\\s+/g, ' ');
     return 'definition: ' + /127\\.0\\.0\\.1:4010\\/openapi\\.json/.test(text) + ' | title: ' + /Veterinary API/.test(text) + ' | requests: ' + /List patients/.test(text) + ' | written: ' + ((await names()).length !== before.length);`,
  ),
  step(
    'it-imports-as-a-collection',
    `const count = async () => (await names()).length;
     const before = await count();
     btn(/^Import$/).click();
     if (!(await __t.waitFor(() => document.querySelector('[data-import-done]'), 8000))) return 'NOT IMPORTED';
     const made = (await count()) - before;
     btn(/^Close$/).click();
     const closed = await __t.waitFor(() => !dlg(), 3000);
     const row = await __t.waitFor(() => [...document.querySelectorAll('[role=treeitem]')].find((r) => /^Veterinary API/.test(r.textContent.trim())), 3000);
     return 'collections made: ' + made + ' | closed: ' + !!closed + ' | in the sidebar: ' + !!row;`,
  ),
];

module.exports = withExpect(steps, {
  'the-dialog-takes-a-link': /placeholder names it: true \| off without a link: true \| on with one: true/,
  'the-page-is-previewed': /definition: true \| title: true \| requests: true \| written: false/,
  'it-imports-as-a-collection': /collections made: 1 \| closed: true \| in the sidebar: true/,
});
