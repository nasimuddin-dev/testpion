import { Package, Plus, Save, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { call } from '../api';
import { promptText, toastError, useApp, attempt } from '../store';
import { confirmDiscard } from '../lib/unsaved-work';
import { confirmDelete } from '../lib/undo-delete';
import { CodeEditor } from './CodeEditor';
import { GitMark } from './GitMark';
import { Busy, Button, cx, Empty, Modal } from './ui';

const NAME = /^(@[A-Za-z0-9][\w.-]*\/)?[A-Za-z0-9][\w.-]*$/;
const TEMPLATE = `// Shared code for scripts. Use it with: const utils = tp.require('NAME');
// Packages are CommonJS modules: put what they offer on module.exports.
module.exports = {
  bearer(token) {
    return 'Bearer ' + token;
  },
};
`;

/**
 * Script packages: shared modules that scripts load with tp.require('name'), like Postman's package
 * library. They are files in the workspace (packages/<name>.js), so they travel with it in git.
 */
export function ScriptPackagesDialog({ onClose }: { onClose(): void }) {
  const [list, setList] = useState<Array<{ name: string; size: number }>>([]);
  const [sel, setSel] = useState<string>();
  const [code, setCode] = useState('');
  /** The code as it is in the file; undefined while it is read. */
  const [saved, setSaved] = useState<string>();
  const reload = () => call<Array<{ name: string; size: number }>>('packages.list').then(setList);
  useEffect(() => void reload(), []);
  useEffect(() => {
    if (!sel) return;
    // never the code of the package before under this one's name: Save would write it there
    let live = true;
    setSaved(undefined);
    void call<string | null>('packages.get', { name: sel }).then((c) => {
      if (!live) return;
      setCode(c ?? '');
      setSaved(c ?? '');
    }, (e: unknown) => {
      if (!live) return;
      setSel(undefined);
      toastError(e);
    });
    return () => void (live = false);
  }, [sel]);
  const dirty = !!sel && saved !== undefined && code !== saved;
  /** Another package: edits that are not saved are asked about first. */
  const pick = async (name: string) => {
    if (name !== sel && (!dirty || (await confirmDiscard([sel!], 'item')))) setSel(name);
  };
  const save = async () => {
    if (!sel || saved === undefined) return;
    await attempt(async () => {
      await call('packages.save', { name: sel, code });
      setSaved(code);
      await reload();
      useApp.getState().toast(`Saved package ${sel}`, 'success');
    });
  };
  const create = async () => {
    const name = (await promptText('New script package', { message: 'Name, e.g. utils or @team/auth', okLabel: 'Create' }))?.trim();
    if (!name) return;
    if (!NAME.test(name)) return useApp.getState().toast('Use letters, digits, . _ - (and an optional @scope/)', 'error');
    if (dirty && !(await confirmDiscard([sel!], 'item'))) return;
    if (list.some((p) => p.name === name)) return setSel(name);
    await call('packages.save', { name, code: TEMPLATE.replace('NAME', name) });
    await reload();
    setSel(name);
  };
  // a package cannot be put back (the registry's delete policy): it asks first, through the one helper
  const remove = () =>
    sel &&
    confirmDelete({
      kind: 'script-package',
      name: sel,
      detail: 'Scripts that tp.require it will fail.',
      run: async () => {
        await call('packages.delete', { name: sel });
        setSel(undefined);
        setCode('');
        await reload();
      },
    });
  return (
    <Modal
      title="Script packages"
      help="test-runner/script-packages"
      onClose={onClose}
      onSubmit={() => void save()}
      dirty={dirty}
      width={1000}
      footer={
        <>
          <span className="mr-auto text-xs text-muted">
            In a script: <code>const auth = tp.require('{sel ?? 'name'}');</code> Packages are files in the workspace (<code>packages/</code>).
          </span>
          {sel && (
            <Button variant="ghost" icon={<Trash2 size={13} />} onClick={() => void remove()}>
              Delete
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" icon={<Save size={13} />} disabled={!dirty} reason="Nothing changed yet" onClick={() => void save()}>
            {dirty ? 'Save*' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="flex h-[60vh] min-h-0 border border-line rounded-md overflow-hidden">
        <div className="w-56 shrink-0 border-r border-line flex flex-col">
          <div className="p-2 border-b border-line flex items-center gap-2">
            <GitMark to={{ section: 'script-package' }} />
            <Button size="sm" className="flex-1" icon={<Plus size={12} />} onClick={() => void create()}>
              New package
            </Button>
          </div>
          <div className="flex-1 overflow-auto py-1">
            {list.map((p) => (
              <button key={p.name} className={cx('w-full text-left px-3 py-1.5 text-sm mono truncate flex items-center gap-2', sel === p.name ? 'bg-accent-soft text-accent' : 'hover:bg-hover')} onClick={() => void pick(p.name)}>
                <Package size={12} className="shrink-0 text-muted" />
                <span className="truncate">{p.name}</span>
                <span className="ml-auto" />
                <GitMark to={{ kind: 'git-file', path: `packages/${p.name}.js` }} />
              </button>
            ))}
          </div>
        </div>
        <div className="flex-1 min-w-0">
          {sel && saved === undefined ? (
            <Busy>Reading the package…</Busy>
          ) : sel ? (
            <CodeEditor key={sel} language="javascript" value={code} onChange={setCode} />
          ) : (
            <Empty icon={<Package size={24} />} title={list.length ? 'Select a package' : 'No packages yet'}>
              Shared code for pre-request and test scripts, loaded with <code>tp.require('name')</code> as in Postman's package library. Scripts imported from Postman that use packages work once the packages are here.
            </Empty>
          )}
        </div>
      </div>
    </Modal>
  );
}
