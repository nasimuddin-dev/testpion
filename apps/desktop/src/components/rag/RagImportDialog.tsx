import { plural } from '../../lib/format';
import { useState } from 'react';
import { call } from '../../api';
import { useApp, attempt } from '../../store';
import { pickTextFile } from '../../lib/files';
import { Button, Callout, Checkbox, Field, Modal, Select } from '../ui';

type Format = 'auto' | 'ragas' | 'deepeval' | 'nvidia' | 'promptfoo' | 'beir' | 'otel';

const FORMATS: Array<{ id: Format; label: string; hint: string }> = [
  { id: 'auto', label: 'Find it from the columns', hint: 'Ragas, DeepEval, NVIDIA retriever data and promptfoo files are recognised by their column names.' },
  { id: 'ragas', label: 'Ragas', hint: 'An EvaluationDataset / SingleTurnSample file: user_input, reference, reference_contexts, reference_context_ids, response, retrieved_contexts.' },
  { id: 'deepeval', label: 'DeepEval', hint: 'Goldens or test cases: input, expected_output, context, actual_output, retrieval_context.' },
  { id: 'nvidia', label: 'NVIDIA retriever data', hint: 'query + pos_doc / positive_passages (the gold chunks) and optional negatives.' },
  { id: 'promptfoo', label: 'promptfoo tests', hint: 'A config or list of tests (YAML or JSON): vars (the question, a context) and checks (the expected value).' },
  { id: 'otel', label: 'Traces of your app (OpenTelemetry)', hint: 'An OTLP/JSON export of traces: every trace with a model call becomes a record with the question, the answer the system gave, what it retrieved and the tools it called. Read the records for personal data before you commit them.' },
  { id: 'beir', label: 'BEIR (queries + qrels)', hint: 'queries.jsonl, the qrels file (query-id, corpus-id, score) and optionally corpus.jsonl for the gold texts.' },
];

/**
 * Import a dataset another tool wrote (data only: nothing in a file is executed) as RAG records: Ragas, DeepEval, NVIDIA
 * retriever data, promptfoo tests, and BEIR's three files. What was left out or changed is said. One dialog for every format.
 */
export function RagImportDialog({ onImport, onClose }: { onImport(text: string): void; onClose(): void }) {
  const [format, setFormat] = useState<Format>('auto');
  // traces: one record a conversation instead of one a trace
  const [join, setJoin] = useState(false);
  const [files, setFiles] = useState<{ file?: { name: string; text: string }; qrels?: { name: string; text: string }; corpus?: { name: string; text: string } }>({});
  const [notes, setNotes] = useState<string[]>([]);
  // how many records came in: the dialog stays open to show the notes, and a second Import would add the same records again
  const [imported, setImported] = useState<number>();
  const f = FORMATS.find((x) => x.id === format)!;
  const pick = async (key: 'file' | 'qrels' | 'corpus', accept = '.jsonl,.json,.csv,.tsv,.ndjson,.yaml,.yml') => {
    const picked = await pickTextFile(accept);
    if (picked) {
      setFiles((s) => ({ ...s, [key]: picked }));
      setImported(undefined);
      setNotes([]);
    }
  };
  const run = async () => {
    await attempt(async () => {
      const r =
        format === 'beir'
          ? await call<{ count: number; notes: string[]; text: string }>('rag.importBeir', { queries: files.file!.text, qrels: files.qrels!.text, corpus: files.corpus?.text })
          : await call<{ from: string; count: number; notes: string[]; text: string }>('rag.convert', { text: files.file!.text, name: files.file!.name, from: format === 'auto' ? undefined : format, ...(format === 'otel' && join ? { joinConversations: true } : {}) });
      setNotes(r.notes);
      setImported(r.count);
      onImport(r.text);
      useApp.getState().toast(`Imported ${r.count} records${r.notes.length ? `. ${r.notes[0]}` : ''}`, r.notes.length ? 'info' : 'success');
      if (!r.notes.length) onClose();
    });
  };
  const ready = !!files.file && (format !== 'beir' || !!files.qrels) && imported === undefined;
  return (
    <Modal
      title="Import a dataset"
      onClose={onClose}
      onSubmit={() => void run()}
      width={600}
      footer={
        <>
          <Button onClick={onClose}>{imported !== undefined ? 'Close' : 'Cancel'}</Button>
          <Button variant="primary" disabled={!ready} reason={imported !== undefined ? 'Imported already' : format === 'beir' ? 'Choose the corpus and the qrels files' : 'Choose a file first'} onClick={() => void run()} data-rag-import-run>
            Import
          </Button>
        </>
      }
    >
      <div className="grid gap-3 text-sm" data-rag-import-dialog>
        <Field label="Format" hint={f.hint}>
          <Select value={format} onChange={(e) => setFormat(e.target.value as Format)} aria-label="Dataset format">
            {FORMATS.map((x) => (
              <option key={x.id} value={x.id}>
                {x.label}
              </option>
            ))}
          </Select>
        </Field>
        {format === 'otel' && <Checkbox checked={join} onChange={setJoin} label="One record per conversation, with its turns in order" data-rag-import-join="" />}
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void pick('file')} data-rag-import-file>
            {format === 'beir' ? 'Queries…' : 'Choose the file…'}
          </Button>
          <span className="text-xs text-muted">{files.file?.name ?? 'no file'}</span>
        </div>
        {format === 'beir' && (
          <>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => void pick('qrels', '.tsv,.txt,.csv,.qrels')} data-rag-import-qrels>
                Qrels…
              </Button>
              <span className="text-xs text-muted">{files.qrels?.name ?? 'required'}</span>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => void pick('corpus', '.jsonl,.json')}>
                Corpus…
              </Button>
              <span className="text-xs text-muted">{files.corpus?.name ?? 'optional: fills the gold texts'}</span>
            </div>
          </>
        )}
        {imported !== undefined && (
          <p className="text-ok" role="status" data-rag-import-done>
            Imported {plural(imported, 'record')}. Choose another file to import more.
          </p>
        )}
        {notes.map((n) => (
          <Callout key={n} tone="warn">
            {n}
          </Callout>
        ))}
      </div>
    </Modal>
  );
}
