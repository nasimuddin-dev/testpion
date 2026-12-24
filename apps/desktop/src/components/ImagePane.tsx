import { useEffect, useState } from 'react';
import { formatBytes, type ImageFacts } from '@testpion/shared';
import { Badge } from './ui';

/** An image with its format, dimensions and size, on a checkerboard that shows what is transparent. The one way an image body is drawn. */
export function ImagePane({ src, facts: f }: { src: string; facts: ImageFacts }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  return (
    <div className="h-full flex flex-col min-h-0" data-view="image">
      <div className="px-3 py-1.5 text-xs flex gap-2 items-center border-b border-line shrink-0 flex-wrap">
        <Badge>{f.format.toUpperCase()}</Badge>
        {f.width && f.height ? (
          <span className="mono" data-image-size>
            {f.width} × {f.height} px
          </span>
        ) : (
          <span className="text-muted">size in pixels unknown</span>
        )}
        <span className="text-muted">{formatBytes(f.bytes)}</span>
        {f.note && <span className="text-warn">{f.note}</span>}
      </div>
      <div
        className="flex-1 min-h-0 overflow-auto p-3 grid place-items-start"
        style={{
          backgroundImage: 'conic-gradient(color-mix(in srgb, currentColor 14%, transparent) 25%, transparent 0 50%, color-mix(in srgb, currentColor 14%, transparent) 0 75%, transparent 0)',
          backgroundSize: '16px 16px',
        }}
      >
        {broken ? (
          <div className="bg-panel rounded p-3 text-sm text-bad">The bytes do not draw as {f.format}: the file may be cut short or damaged.</div>
        ) : (
          <img src={src} alt={`Response body as ${f.format}`} className="max-w-full h-auto" onError={() => setBroken(true)} />
        )}
      </div>
    </div>
  );
}
