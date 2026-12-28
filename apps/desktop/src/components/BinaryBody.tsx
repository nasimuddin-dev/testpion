import { useEffect, useMemo, useState } from 'react';
import { bytesOfBase64, formatBytes, imageFacts } from '@testpion/shared';
import { call, visualizationUrl } from '../api';
import type { HttpResponseData } from '../types';
import { useHoldsSecret } from '../lib/hide-secrets';
import { hexDumpOf } from '../lib/hex-dump';
import { ImagePane } from './ImagePane';
import { Button, Empty } from './ui';

export type BinaryKind = 'image' | 'pdf' | 'audio' | 'video';

/** What a body that is not text can be shown as, from its type; undefined: its bytes only. */
export function binaryKindOf(contentType: string): BinaryKind | undefined {
  const t = contentType.toLowerCase();
  if (/^image\/(?!svg)/.test(t)) return 'image';
  if (/^application\/(x-)?pdf/.test(t)) return 'pdf';
  if (/^audio\//.test(t)) return 'audio';
  if (/^video\//.test(t)) return 'video';
  return undefined;
}

interface Bytes {
  base64: string;
  size: number;
}
/** The most of a body that is read to show it. */
const MAX_SHOWN = 25 * 1024 * 1024;
const PAGE = 16 * 1024;

const read = (payloadPath: string, offset: number, length: number) => call<Bytes>('http.bodyBytes', { payloadPath, offset, length });

function NotShown({ size }: { size: number }) {
  return (
    <Empty title="Too large to show">
      This body is {formatBytes(size)}; up to {formatBytes(MAX_SHOWN)} is shown here. Save the response to open it, or look at its bytes under Hex.
    </Empty>
  );
}

/** A PDF in Chromium's viewer, on the isolated origin of the visualizations: the app's own page allows no other frames. */
function PdfBody({ path }: { path: string }) {
  const [page, setPage] = useState<{ id?: string; error?: string }>();
  useEffect(() => {
    let live = true;
    setPage(undefined);
    void call<{ id: string }>('http.pdfPage', { payloadPath: path }).then(
      (r) => live && setPage(r),
      (e) => live && setPage({ error: (e as Error).message }),
    );
    return () => {
      live = false;
    };
  }, [path]);
  if (page?.error) return <Empty title="Could not read the body">{page.error}</Empty>;
  if (!page?.id) return <div className="p-3 text-sm text-muted">Reading…</div>;
  return <iframe title="PDF" className="h-full w-full bg-white" data-view="pdf" src={visualizationUrl(page.id)} />;
}

/** An image, a PDF, a sound or a video, drawn from the bytes kept on this computer. */
export function MediaBody({ response, kind }: { response: HttpResponseData; kind: BinaryKind }) {
  const [bytes, setBytes] = useState<Uint8Array>();
  const [failed, setFailed] = useState<string>();
  const path = response.payloadPath;
  const tooLarge = response.size > MAX_SHOWN;
  useEffect(() => {
    let live = true;
    setBytes(undefined);
    setFailed(undefined);
    if (path && !tooLarge && kind !== 'pdf')
      void read(path, 0, MAX_SHOWN).then(
        (r) => live && setBytes(bytesOfBase64(r.base64) ?? new Uint8Array()),
        (e) => live && setFailed((e as Error).message),
      );
    return () => {
      live = false;
    };
  }, [path, tooLarge, kind]);
  const url = useMemo(() => (bytes ? URL.createObjectURL(new Blob([bytes as BlobPart], { type: response.contentType.split(';')[0]!.trim() })) : undefined), [bytes, response.contentType]);
  useEffect(() => (url ? () => URL.revokeObjectURL(url) : undefined), [url]);
  if (tooLarge) return <NotShown size={response.size} />;
  if (!path) return <Empty title="Body not kept">The bytes of this response were not kept. Send the request again to see it.</Empty>;
  if (kind === 'pdf') return <PdfBody path={path} />;
  if (failed) return <Empty title="Could not read the body">{failed}</Empty>;
  if (!bytes || !url) return <div className="p-3 text-sm text-muted">Reading…</div>;
  if (kind === 'image') return <ImagePane src={url} facts={imageFacts(bytes, response.size) ?? { format: response.contentType.replace(/^image\/|;.*$/gi, ''), bytes: response.size }} />;
  return (
    <div className="h-full grid place-items-center p-3" data-view={kind}>
      {kind === 'audio' ? <audio controls src={url} className="w-full max-w-xl" /> : <video controls src={url} className="max-h-full max-w-full" />}
    </div>
  );
}

/** The bytes of a body as a hex dump, a page at a time: of the kept file when there is one, else of the text shown. */
export function HexBody({ response }: { response: HttpResponseData }) {
  const path = response.payloadPath;
  const text = path ? undefined : response.bodyPreview;
  const covered = useHoldsSecret(response.bodyPreview);
  const [dump, setDump] = useState<{ of: HttpResponseData; text: string; shown: number; total: number }>();
  const [failed, setFailed] = useState<string>();
  const more = async (from: number, before: string) => {
    try {
      let part: Uint8Array;
      let total: number;
      if (path) {
        const r = await read(path, from, PAGE);
        part = bytesOfBase64(r.base64) ?? new Uint8Array();
        total = r.size;
      } else {
        const all = new TextEncoder().encode(text ?? '');
        part = all.subarray(from, from + PAGE);
        total = all.length;
      }
      setDump({ of: response, text: `${before}${before ? '\n' : ''}${hexDumpOf(part, from)}`, shown: from + part.length, total });
    } catch (e) {
      setFailed((e as Error).message);
    }
  };
  useEffect(() => {
    setFailed(undefined);
    setDump(undefined);
    void more(0, '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [response]);
  if (failed) return <Empty title="Could not read the body">{failed}</Empty>;
  if (!dump || dump.of !== response) return <div className="p-3 text-sm text-muted">Reading…</div>;
  return (
    <div className="h-full overflow-auto" data-view="hex">
      {covered && <p className="px-3 pt-2 text-xs text-muted">Hidden: these bytes hold a secret (Secrets hidden, in the status bar).</p>}
      <pre className="p-3 mono text-xs whitespace-pre" data-secret-covered={covered || undefined}>{dump.text}</pre>
      {dump.shown < dump.total && (
        <div className="px-3 pb-3 flex items-center gap-2 text-xs text-muted">
          {formatBytes(dump.shown)} of {formatBytes(dump.total)}
          <Button size="sm" onClick={() => void more(dump.shown, dump.text)}>
            Show more
          </Button>
        </div>
      )}
    </div>
  );
}
