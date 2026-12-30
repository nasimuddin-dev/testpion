import { plural } from '../../lib/format';
import { Database, Radio } from 'lucide-react';
import { useState } from 'react';
import { call } from '../../api';
import { datasetActions } from '../../lib/dataset-menu';
import { deleteWithUndo, restoreDeleted } from '../../lib/undo-delete';
import { closeTabsFor } from '../EditorTabs';
import { openRef, revealInSidebar } from '../../lib/open-ref';
import { CountPill, treeKeys } from '../TreeParts';
import { TreeRowShell } from '../TreeRowShell';
import { attempt } from '../../store';
import { useRpc } from '../../lib/use-rpc';
import { AiAction } from '../ai/AiAction';
import { Badge, Button, Empty, FilterInput, SectionTitle, Spinner } from '../ui';
import { RagCaptureDialog } from './RagCaptureDialog';
import { RagTestsetDialog } from './RagTestsetDialog';

interface DatasetRow {
  path: string;
  name: string;
  format: string;
  records?: number;
}

const useDatasets = () => useRpc<{ datasets: DatasetRow[] }>('rag.testset.sources', undefined, { reloadOn: ['data.changed'], keep: true });

/** AI Lab ▸ RAG ▸ Data, the list: the datasets of the workspace with their record counts (the files of datasets/). */
export function RagDatasetsList() {
  const data = useDatasets();
  const [dialog, setDialog] = useState<'generate' | 'capture'>();
  const [filter, setFilter] = useState('');
  if (!data)
    return (
      <div className="p-4 grid place-items-center">
        <Spinner />
      </div>
    );
  const f = filter.trim().toLowerCase();
  const shown = data.datasets.filter((d) => !f || `${d.name} ${d.format}`.toLowerCase().includes(f));
  const remove = (name: string) =>
    deleteWithUndo({
      kind: 'dataset',
      name,
      trash: true,
      focus: `rag-datasets:${name}`,
      run: async () => {
        closeTabsFor([name]);
        await call('datasets.delete', { name });
      },
      undo: () => restoreDeleted('dataset', name),
    });
  return (
    <div className="flex flex-col min-h-0 h-full" data-rag-datasets-list onKeyDown={treeKeys}>
      <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 border-b border-line">
        <SectionTitle size="sm" as="span">Datasets</SectionTitle>
        {data.datasets.length > 0 && <CountPill n={data.datasets.length} />}
      </div>
      {data.datasets.length > 0 && (
        <div className="p-2 shrink-0">
          <FilterInput className="w-full" placeholder="Filter datasets" label="Filter datasets" value={filter} onChange={setFilter} />
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-auto" role="tree" aria-label="Datasets">
        {shown.map((d) => (
          <div key={d.path} data-rag-dataset-row={d.name}>
            <TreeRowShell
              kind="dataset"
              nodeId={`rag-datasets:${d.name}`}
              label={d.name}
              tall
              className="pl-2"
              git={{ kind: 'dataset', name: d.name }}
              drag={[{ kind: 'dataset', name: d.name }]}
              onClick={() => void openRef({ kind: 'dataset', name: d.name })}
              onOpen={() => void openRef({ kind: 'dataset', name: d.name })}
              ctx={() => ({
                ref: { kind: 'dataset', name: d.name },
                name: d.name,
                on: {
                  ...datasetActions(d.name),
                  revealInSidebar: () => revealInSidebar({ kind: 'dataset', name: d.name }),
                  duplicate: () => void attempt(() => call('datasets.duplicate', { name: d.name })),
                  delete: () => void remove(d.name),
                },
              })}
            >
              <span className="flex-1 min-w-0">
                <span className="flex items-center gap-1.5">
                  <Database size={12} className="text-muted shrink-0" />
                  <span className="truncate">{d.name}</span>
                  <Badge>{d.format}</Badge>
                </span>
                <span className="block text-xs text-muted">{d.records !== undefined ? `${plural(d.records, 'record')}` : 'records not counted'}</span>
              </span>
            </TreeRowShell>
            {d.format === 'jsonl' && (
              <AiAction
                variant="link"
                className="ml-8 mb-1"
                label="Draft reference answers…"
                hint="The AI writes a reference answer for each record that has none, from the passages that record retrieved (not from the system’s own answer); each draft is checked against its passages and offered for you to review before anything is written."
                request={() => ({ task: 'rag-draft-references', title: `Draft reference answers for ${d.name}`, context: { dataset: d.name } })}
              />
            )}
          </div>
        ))}
        {data.datasets.length > 0 && !shown.length && <Empty title="No matches">Try another filter.</Empty>}
        {!data.datasets.length && (
          <Empty
            title="No datasets yet"
            actions={[
              { label: 'Generate a test set…', onClick: () => setDialog('generate') },
              { label: 'From captured calls…', icon: <Radio size={13} />, onClick: () => setDialog('capture') },
            ]}
          >
            A dataset is a file in datasets/ that an evaluation runs: made from your documents, or from real calls.
          </Empty>
        )}
        {dialog === 'generate' && <RagTestsetDialog onClose={() => setDialog(undefined)} />}
        {dialog === 'capture' && <RagCaptureDialog onClose={() => setDialog(undefined)} />}
      </div>
    </div>
  );
}

/** AI Lab ▸ RAG ▸ Data, the page: the two ways to make a dataset (from documents with AI, from captured calls without it). */
export function RagDataIntro() {
  const [dialog, setDialog] = useState<'generate' | 'capture'>();
  return (
    <>
      <h2 className="text-lg font-semibold mb-1">Datasets for a RAG system</h2>
      <p className="text-muted max-w-2xl mb-4">
        An evaluation needs questions. Make them from your own documents, with reference answers and the passages they come from, each one checked before you see it; or build them from the calls your users already made.
      </p>
      <div className="flex gap-2 flex-wrap mb-6" data-rag-data-actions>
        <AiAction variant="primary" label="Generate a test set from documents…" hint="The AI writes questions with reference answers from chunks of your documents; every question is verified and offered for review. Cost and what will be sent are shown first." open={() => setDialog('generate')} request={() => ({ task: 'rag-generate-testset', title: 'Generate a RAG test set', context: {} })} preview={false} />
        <Button icon={<Radio size={13} />} onClick={() => setDialog('capture')} data-rag-capture-open>
          Create dataset from captured calls…
        </Button>
      </div>
      <ol className="list-decimal pl-5 text-muted flex flex-col gap-1 max-w-2xl">
        <li>From documents: pick files, a folder or public pages; TestPion splits them into passages the same way every time and the AI asks single-hop, multi-hop, abstract, unanswerable and adversarial questions about them.</li>
        <li>Each question is checked: its reference is supported by its passages, an unanswerable one is not answerable from your documents, and nothing repeats. Review them, then add the ones you want to the dataset.</li>
        <li>From calls: History, a saved Debugger session, a HAR file or a run become records with the question, the answer and the retrieved contexts; secrets and personal data are masked and nothing is sent to a model.</li>
      </ol>
      {dialog === 'generate' && <RagTestsetDialog onClose={() => setDialog(undefined)} />}
      {dialog === 'capture' && <RagCaptureDialog onClose={() => setDialog(undefined)} />}
    </>
  );
}
