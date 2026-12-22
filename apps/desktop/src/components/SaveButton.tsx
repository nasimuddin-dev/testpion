import { Save } from 'lucide-react';
import { Button } from './ui';

/**
 * The Save of an editor, the same in every one: Save (Ctrl+S), and nothing to save while a saved item is unchanged (the
 * tab's dot and the breadcrumb's "unsaved changes" say when there is). An item that is not saved yet can always be saved.
 */
export function SaveButton({ saved, dirty, onSave, size, reason, compact }: { /** It is in the workspace already. */ saved: boolean; dirty: boolean; onSave(): unknown; size?: 'sm'; /** Why it cannot be saved at all (a shared file). */ reason?: string; /** The label gives way to the icon in a narrow bar. */ compact?: boolean }) {
  return (
    <Button size={size} className="shrink-0" icon={<Save size={size === 'sm' ? 12 : 13} />} disabled={!!reason || (saved && !dirty)} reason={reason ?? 'Nothing changed yet'} onClick={() => void onSave()} title="Save (Ctrl+S)" data-save>
      {compact ? <span className="hidden @[52rem]:inline">Save</span> : 'Save'}
    </Button>
  );
}
