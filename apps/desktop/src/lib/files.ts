import { call } from '../api';
import { useApp, attempt, promptText } from '../store';
import { plural } from './format';

/**
 * Host-agnostic file handling for the UI (desktop today, browser / cloud later). The UI never gets
 * local paths to read: files are picked in the browser and their content goes over RPC, and saved
 * files are either written by the backend (native dialog) or downloaded here.
 */

/** What backend "save" handlers return (see saveOrDownload in the backend). */
export interface SaveResult {
  path?: string;
  download?: { name: string; content: string; encoding: 'base64' | 'utf8'; type: string };
}

/** Start an API definition from nothing: asks its name, makes it in specs/ and opens its Design tab. Its path, or undefined. */
export async function newApiDefinition(): Promise<string | undefined> {
  const title = (await promptText('New API definition', { message: 'What the API is called', placeholder: 'Orders API', okLabel: 'Create' }))?.trim();
  if (!title) return undefined;
  let path: string | undefined;
  await attempt(async () => {
    path = (await call<{ path: string }>('openapi.spec.create', { title })).path;
    useApp.getState().openIntent('apidef', { spec: path, tab: 'design' });
  });
  return path;
}

/** Download content in the browser. */
export function downloadContent(name: string, content: string, opts: { encoding?: 'base64' | 'utf8'; type?: string } = {}): void {
  const blob =
    opts.encoding === 'base64'
      ? new Blob([Uint8Array.from(atob(content), (c) => c.charCodeAt(0))], { type: opts.type ?? 'application/octet-stream' })
      : new Blob([content], { type: opts.type ?? 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Finish a save: download it when the backend returned content, and tell the user where it went. */
export function finishSave(r: SaveResult | null | undefined, what: string): void {
  if (!r) return;
  if (r.download) {
    downloadContent(r.download.name, r.download.content, { encoding: r.download.encoding, type: r.download.type });
    useApp.getState().toast(`${what} downloaded as ${r.download.name}`, 'success');
  } else if (r.path) useApp.getState().toast(`${what} saved to ${r.path}`, 'success');
}

/**
 * Hand over what a backend save returned: a browser host's content is downloaded here, a desktop host has written the file
 * already. False when nothing was saved (the save dialog was cancelled): the caller says nothing then, and nothing is downloaded.
 */
export function deliverSave(r: SaveResult | null | undefined): boolean {
  if (r?.download) downloadContent(r.download.name, r.download.content, { encoding: r.download.encoding, type: r.download.type });
  return !!(r?.download || r?.path);
}

/** Show HTML or text returned by the backend in a new browser tab (where there is no desktop shell). */
export function viewContent(v: { content: string; encoding: 'base64' | 'utf8'; type: string }): void {
  const bytes = v.encoding === 'base64' ? Uint8Array.from(atob(v.content), (c) => c.charCodeAt(0)) : new TextEncoder().encode(v.content);
  const url = URL.createObjectURL(new Blob([bytes], { type: v.type }));
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Let the user pick a text file in the browser; resolves with its name and content (null if cancelled). */
/**
 * Generate an integration suite (a flow per resource) from an API definition or a collection, after a confirmation that
 * says what gets written; the toast names the variables to set. The Preview tab and the Collections view share it.
 */
export async function generateFlows(source: { path: string } | { collectionId: string; name: string }, confirmAction: (o: { title: string; message: string; confirmLabel: string }) => Promise<boolean>) {
  const from = 'path' in source ? 'this definition' : `"${source.name}"`;
  const ok = await confirmAction({
    title: `Generate integration flows from ${from}?`,
    message:
      'One test file per resource under tests/<api>/flows/: create it, read it back, update it, see it listed, delete it and see it gone, each step depending on the one before, the created id flowing between them; the login operation first. Files that exist are kept.',
    confirmLabel: 'Generate flows',
  });
  if (!ok) return;
  await attempt(async () => {
    const r = await call<{ written: Array<{ path: string; tests: number }>; skipped: string[]; resources: string[]; variables: string[] }>('openapi.generateFlows', 'path' in source ? { path: source.path } : { collectionId: source.collectionId });
    const n = r.written.reduce((k, f) => k + f.tests, 0);
    useApp
      .getState()
      .toast(
        r.written.length
          ? `${r.resources.length} flows, ${plural(n, 'step')}${r.skipped.length ? ` (${plural(r.skipped.length, 'file')} kept as they were)` : ''}. The environment must set ${r.variables.map((v) => `{{${v}}}`).join(', ')}; review the bodies, then run the suite`
          : r.skipped.length
            ? `Every file exists already: ${r.skipped.join(', ')}`
            : 'No resource to make a flow of: the API needs a POST with a sibling GET / PUT / DELETE /{id} path',
        r.written.length ? 'success' : 'warning',
        r.written.length ? { label: 'Open tests', onClick: () => useApp.getState().setView('tests') } : undefined,
      );
  });
}

export function pickTextFile(accept: string): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = async () => {
      const f = input.files?.[0];
      resolve(f ? { name: f.name, text: await f.text() } : null);
    };
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Read a picked file as base64 (a SAZ archive is binary). */
export function pickBinaryFile(accept: string): Promise<{ name: string; base64: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      resolve({ name: f.name, base64: btoa(bin) });
    };
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Whether this host has native open/save dialogs (desktop app); false in the browser / cloud. */
export function hasNativeDialogs(): boolean {
  return !!(useApp.getState().info as { nativeDialogs?: boolean } | undefined)?.nativeDialogs;
}
