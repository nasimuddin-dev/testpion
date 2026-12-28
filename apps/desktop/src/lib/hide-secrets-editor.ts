import type * as Monaco from 'monaco-editor';
import { coveredIn, onCoverChange, revealSecret } from './hide-secrets';

/** Above this many characters, typing reads the text again after a pause instead of at every key. */
const BIG = 100_000;

/**
 * Hide secrets in the code editors (every one, the two sides of a comparison too): a cover over each secret of the text.
 * From the text and not from the screen, because a long token is broken over several lines there.
 */
export function installSecretCover(monaco: typeof Monaco): void {
  monaco.editor.onDidCreateEditor((editor) => {
    const cover = editor.createDecorationsCollection();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const paint = () => {
      clearTimeout(timer);
      const model = editor.getModel();
      const parts = model ? coveredIn(model.getValue()) : [];
      if (!model || !parts.length) return void (cover.length && cover.clear());
      cover.set(parts.map((p) => ({ range: monaco.Range.fromPositions(model.getPositionAt(p.start), model.getPositionAt(p.end)), options: { inlineClassName: 'secret-covered' } })));
    };
    const off = onCoverChange(paint);
    editor.onDidChangeModel(paint);
    editor.onDidChangeModelContent((e) => {
      if (e.isFlush || (editor.getModel()?.getValueLength() ?? 0) <= BIG) return paint();
      clearTimeout(timer);
      timer = setTimeout(paint, 200);
    });
    editor.onMouseDown((e) => {
      const at = e.target.position;
      const model = editor.getModel();
      const hit = at && model && cover.getRanges().find((r) => r.containsPosition(at));
      if (hit) revealSecret(model.getValueInRange(hit));
    });
    editor.onDidDispose(() => {
      clearTimeout(timer);
      off();
    });
  });
}
