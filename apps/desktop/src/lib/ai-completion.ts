import type * as Monaco from 'monaco-editor';
import { call } from '../api';
import { toastError, useApp } from '../store';

/** What an editor knows about its script; read when a completion is asked for. */
export interface EditorAi {
  phase: 'pre' | 'post';
  environment?: string;
  request?: unknown;
  response?: unknown;
}

// only editors that register are completed: other JavaScript editors (packages, debugger rules) have another API than tp.*
const editors = new WeakMap<Monaco.editor.ITextModel, () => EditorAi>();
/** While typing, a failure is not repeated at every key: automatic completion rests until this time. */
let restUntil = 0;
const TYPING_PAUSE_MS = 600;

const mode = (): 'key' | 'typing' | 'off' => {
  const ai = useApp.getState().settings?.ai as { completion?: 'key' | 'typing' | 'off'; hidden?: boolean } | undefined;
  return ai?.hidden ? 'off' : (ai?.completion ?? 'key');
};

/** AI completion for one script editor (Alt+\\, and its context menu); `ctx` is read at each request. */
export function enableAiCompletion(editor: Monaco.editor.IStandaloneCodeEditor, monaco: typeof Monaco, ctx: () => EditorAi): void {
  const model = editor.getModel();
  if (!model) return;
  editors.set(model, ctx);
  if (mode() === 'off') return;
  const action = editor.addAction({
    id: 'testpion.completeWithAi',
    label: 'Complete with AI',
    keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.Backslash],
    contextMenuGroupId: 'navigation',
    run: () => void editor.trigger('testpion', 'editor.action.inlineSuggest.trigger', {}),
  });
  editor.onDidDispose(() => action.dispose());
}

export function installAiCompletion(monaco: typeof Monaco): void {
  monaco.languages.registerInlineCompletionsProvider('javascript', {
    provideInlineCompletions: async (model, position, context, token) => {
      const ctx = editors.get(model);
      const asked = context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit;
      const how = mode();
      if (!ctx || how === 'off' || (!asked && how !== 'typing')) return { items: [] };
      if (!asked) {
        // only at the end of what is being written, after a pause
        const line = model.getLineContent(position.lineNumber);
        if (Date.now() < restUntil || !/^[\s)\]};,'"`]*$/.test(line.slice(position.column - 1)) || !model.getValue().trim()) return { items: [] };
        await new Promise((r) => setTimeout(r, TYPING_PAUSE_MS));
        if (token.isCancellationRequested) return { items: [] };
      }
      const at = model.getOffsetAt(position);
      const text = model.getValue();
      const requestId = crypto.randomUUID();
      const off = token.onCancellationRequested(() => void call('ai.cancel', { id: requestId }).catch(() => undefined));
      const dom = monaco.editor
        .getEditors()
        .find((e) => e.getModel() === model)
        ?.getDomNode();
      dom?.setAttribute('data-ai-completing', '');
      try {
        const r = await call<{ text: string }>('ai.complete', { ...ctx(), before: text.slice(0, at), after: text.slice(at), requestId });
        if (!r.text || token.isCancellationRequested) return { items: [] };
        return { items: [{ insertText: r.text, range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column) }] };
      } catch (e) {
        if (!token.isCancellationRequested) {
          if (asked) toastError(e, 'Could not complete the script');
          else restUntil = Date.now() + 60_000;
        }
        return { items: [] };
      } finally {
        off.dispose();
        dom?.removeAttribute('data-ai-completing');
      }
    },
    disposeInlineCompletions: () => undefined,
  });
}
