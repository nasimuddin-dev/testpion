// An API definition's Design tab: a new definition made from its name, a schema and an operation added as fields, the
// document in the Definition tab says it, Undo takes it back, a refused change says why, Save writes the file.
// Part of the end-to-end UI regression suite (see e2e/run-e2e.mjs and .claude/skills/ui-regression).
const { withExpect } = require('../lib.cjs');

const H = `
  const vis = (s, r = document) => [...r.querySelectorAll(s)].filter((e) => e.offsetParent);
  const D = () => vis('main [data-api-design]')[0];
  const put = (el, v) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; el.focus(); set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
  const field = (label) => vis('input,select,textarea', D()).find((e) => e.getAttribute('aria-label') === label);
  const write = async (label, v) => { const el = await __t.waitFor(() => field(label), 4000); if (!el) return false; put(el, v); await __t.sleep(60); el.blur(); await __t.sleep(500); return true; };
  const press = (name, root = D()) => { const b = vis('button', root).find((x) => (x.getAttribute('aria-label') ?? x.textContent.trim()) === name); b?.click(); return !!b; };
  const answer = async (v) => { const i = await __t.waitFor(() => document.querySelector('[role=dialog] input'), 4000); if (!i) return false; put(i, v); await __t.sleep(100); [...document.querySelectorAll('[role=dialog] button')].find((b) => /^(Add|Create)$/.test(b.textContent.trim()))?.click(); await __t.sleep(700); return true; };
  const doc = async () => { await __t.tab('Definition'); await __t.sleep(500); const t = (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent)?.getValue() ?? ''; await __t.tab('Design'); await __t.sleep(500); return t; };
`;
const steps = [
  [
    'a-new-definition-from-its-name',
    `(async () => {${H}
      await __t.requests(); await __t.sleep(500);
      const row = await __t.waitFor(() => vis('[data-section="specs"], button').find((b) => /^API definitions/.test(b.textContent.trim())), 5000);
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 20, clientY: r.y + 8 }));
      const item = await __t.waitFor(() => vis('[role=menuitem]').find((m) => m.textContent.trim() === 'New API definition'), 4000);
      if (!item) return 'no menu item';
      item.click();
      if (!(await answer('Pet Shop'))) return 'no question';
      const ok = await __t.waitFor(() => field('Title')?.value === 'Pet Shop', 6000);
      return 'opened: ' + !!ok;
    })()`,
  ],
  [
    'a-schema-and-an-operation-as-fields',
    `(async () => {${H}
      press('Add schema'); await answer('Pet');
      press('Add field'); await answer('id');
      await write('Type of id', 'uuid');
      field('id is required').click(); await __t.sleep(500);
      press('Add operation'); await answer('GET /pets/{petId}');
      await write('Summary', 'One pet');
      await write('Type of 200', 'Pet');
      const t = await doc();
      return 'schema: ' + /Pet:[\\s\\S]*format: uuid[\\s\\S]*required:\\s*- id/.test(t) + ' | operation: ' + /\\/pets\\/\\{petId\\}:\\s*get:/.test(t) + ' | parameter: ' + /name: petId/.test(t) + ' | summary: ' + /summary: One pet/.test(t) + ' | answer: ' + /\\$ref: "?#\\/components\\/schemas\\/Pet/.test(t);
    })()`,
  ],
  [
    'a-refused-change-says-why-and-goes-back',
    `(async () => {${H}
      await write('Type of 200', 'Nope');
      const toast = await __t.waitFor(() => [...document.querySelectorAll('[data-sonner-toast]')].map((x) => x.textContent).find((x) => /no type/.test(x)), 4000);
      return 'said: ' + !!toast + ' | back: ' + (field('Type of 200').value === 'Pet');
    })()`,
  ],
  [
    'undo-and-redo',
    `(async () => {${H}
      press('Undo'); await __t.sleep(700);
      const gone = field('Type of 200').value === '';
      press('Redo'); await __t.sleep(700);
      return 'undone: ' + gone + ' | redone: ' + (field('Type of 200').value === 'Pet');
    })()`,
  ],
  [
    'save-writes-the-file',
    `(async () => {${H}
      vis('main button').find((b) => b.textContent.trim() === 'Save')?.click(); await __t.sleep(900);
      const r = await window.aps.invoke('openapi.spec.get', { path: 'specs/pet-shop.yaml' });
      const t = (r.data ?? r.result ?? r).text ?? JSON.stringify(r).slice(0, 200);
      return 'saved: ' + /summary: One pet/.test(t);
    })()`,
  ],
  [
    'query-once-the-document-says-3-2',
    `(async () => {${H}
      const methods = () => [...(field('Method')?.options ?? [])].map((o) => o.value);
      const before = methods().includes('QUERY');
      await __t.tab('Definition'); await __t.sleep(500);
      const ed = (window.__monaco?.editor.getEditors() ?? []).find((e) => e.getDomNode()?.offsetParent);
      ed.setValue(ed.getValue().replace(/openapi: 3\\.1\\.0/, 'openapi: 3.2.0'));
      await __t.tab('Design');
      const offered = await __t.waitFor(() => methods().includes('QUERY'), 6000);
      if (!offered) return 'before: ' + before + ' | not offered: ' + methods().join();
      const sel = field('Method');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'QUERY');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const moved = await __t.waitFor(() => vis('[data-design-operation="QUERY /pets/{petId}"]')[0], 5000);
      const t = await doc();
      return 'before: ' + before + ' | shown: ' + !!moved + ' | written: ' + /\\/pets\\/\\{petId\\}:\\s*query:/.test(t);
    })()`,
    true,
  ],
];

module.exports = withExpect(steps, {
  'a-new-definition-from-its-name': /^opened: true$/,
  'a-schema-and-an-operation-as-fields': /^schema: true \| operation: true \| parameter: true \| summary: true \| answer: true$/,
  'a-refused-change-says-why-and-goes-back': /^said: true \| back: true$/,
  'undo-and-redo': /^undone: true \| redone: true$/,
  'save-writes-the-file': /^saved: true$/,
  'query-once-the-document-says-3-2': /^before: false \| shown: true \| written: true$/,
});
