import { call } from '../api';
import { promptText, useApp } from '../store';
import type { TreeVariable } from '../components/JsonView';

/**
 * "Save to variable…" on a response field or on selected text (REST and GraphQL): asks for the name, returns the test script
 * with a `tp.environment.set(...)` line added (so the value is refreshed after every send), and sets the
 * variable now. Without an active environment the globals are used. Returns undefined when cancelled.
 */
export async function saveResponseVariable(v: TreeVariable, environment: string | undefined, testScript: string | undefined): Promise<string | undefined> {
  const scope = environment ? 'environment' : 'globals';
  const where = environment ? `the ${environment} environment` : 'the globals';
  const name = (
    await promptText('Save to variable', {
      message: v.read
        ? `After every send, this request's test script stores the value in ${where}, so later requests can use {{name}}.`
        : `The selected text is stored in ${where} as it is now, so later requests can use {{name}}. It is not updated by the next send: nothing beside it says where to find it again.`,
      value: v.name,
      okLabel: 'Save',
    })
  )?.trim();
  if (!name) return undefined;
  if (!/^[\w.-]+$/.test(name)) {
    useApp.getState().toast('Use letters, digits, _ . or - in a variable name', 'error');
    return undefined;
  }
  const stored = await call('currentValues.set', { scope, owner: environment ?? '', key: name, value: v.value }).then(
    () => true,
    () => false,
  );
  if (!v.read) {
    if (!stored) {
      useApp.getState().toast(`{{${name}}} could not be saved in ${where}`, 'error');
      return undefined;
    }
    useApp.getState().toast(`{{${name}}} is set in ${where}.`, 'success');
    return undefined;
  }
  // a pattern or a header may find nothing in the next answer: the variable then keeps what it had
  const line = v.read.startsWith('tp.response.json()') ? `tp.${scope}.set('${name}', ${v.read});` : `{ const found = ${v.read}; if (found) tp.${scope}.set('${name}', found); }`;
  useApp.getState().toast(`{{${name}}} is set, and the Scripts tab keeps it up to date after each send. Save the request to keep the script.`, 'success');
  return testScript?.trim() ? `${testScript.trimEnd()}\n${line}` : line;
}
