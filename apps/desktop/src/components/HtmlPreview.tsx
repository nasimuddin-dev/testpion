import { useMemo, type ReactNode } from 'react';

/** What the preview may do: nothing runs, nothing loads from the network, a link goes nowhere. */
export const PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src data:; form-action 'none'; base-uri 'none'";

/** The page as the preview frame gets it: the policy first, so a policy of the page itself can only narrow it further; a link opens nowhere (no popups in the sandbox). */
export function previewDocument(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><base target="_blank">${html}`;
}

/**
 * An HTML body as a picture of the page, the one way the app draws HTML it did not write (a response in the request
 * editors, a captured exchange in the Debugger): a sandboxed frame with no permissions (no scripts, no forms), no
 * network (Content-Security-Policy), no referrer, links inert. `note` adds to the line above the frame; `empty` is
 * shown when there is no text.
 */
export function HtmlPreview({ text, note, empty = null }: { text?: string; note?: ReactNode; empty?: ReactNode }) {
  const doc = useMemo(() => (text ? previewDocument(text) : undefined), [text]);
  if (!doc) return <>{empty}</>;
  return (
    <div className="h-full flex flex-col min-h-0" data-view="html">
      <div className="px-3 py-1.5 text-xs text-muted border-b border-line shrink-0">
        A picture of the page: scripts, forms and network loads are switched off, so styles and images from the web do not show. {note}
      </div>
      <iframe title="Preview of the response" sandbox="" referrerPolicy="no-referrer" srcDoc={doc} className="flex-1 min-h-0 w-full bg-white" data-html-preview />
    </div>
  );
}
