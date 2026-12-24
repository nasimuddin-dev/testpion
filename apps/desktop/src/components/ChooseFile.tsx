import { FolderOpen } from 'lucide-react';
import { call } from '../api';
import { hasNativeDialogs } from '../lib/files';
import { toastError } from '../store';
import { IconButton } from './ui';

/** Picks the file a body sends, with the system's file dialog. A file of the workspace comes back as `{{workspaceDir}}/…`, so the request works on every computer. */
export function ChooseFile({ what, onPick }: { what: string; onPick(path: string): void }) {
  if (!hasNativeDialogs()) return null; // in a browser there is no path to pick: it is typed
  return (
    <IconButton
      label={`Choose the file of ${what}`}
      onClick={() =>
        void call<{ path?: string }>('http.pickBodyFile').then(
          (r) => r.path && onPick(r.path),
          (e) => toastError(e, 'Could not choose a file'),
        )
      }
    >
      <FolderOpen />
    </IconButton>
  );
}
