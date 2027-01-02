import { useApp } from '../store';
import { openRef } from './open-ref';
import { plural } from './format';

/**
 * WF-12: the HTTP Debugger's capture mode for one API (Capture ▸ Capture traffic for one API…, the RecordDialog): one
 * concept, capture, whichever way the traffic comes in. Every way to open it (the Debugger's Capture menu, the status
 * bar's Tools, the palette, the Collections header) goes to the Debugger first.
 */
export function openReverseProxyCapture(): void {
  const s = useApp.getState();
  s.setView('debugger');
  s.set({ recordOpen: true });
}

/** Record in a browser: the flow it makes belongs to the Tests view. */
export function openBrowserRecord(): void {
  const s = useApp.getState();
  s.setView('tests');
  s.set({ browserRecordOpen: true });
}

/** The flow a browser recording became: said, and opened in the designer. */
export interface RecordedFlow {
  path: string;
  actions: string[];
  secrets: string[];
}
export function showRecordedFlow(r: RecordedFlow): void {
  const s = useApp.getState();
  s.set({ browserRecordOpen: false });
  s.toast(`Created tests/${r.path}: ${plural(r.actions.length, 'action')}${r.secrets.length ? `; set ${r.secrets.join(', ')} in an environment` : ''}`, 'success');
  void openRef({ kind: 'flow', path: r.path });
}
