import { call } from '../api';
import { toastError, useApp } from '../store';
import { copyText } from './clipboard';
import { datasetPath, datasetYaml } from './datasets';
import type { NodeMenuCtx } from './node-menu';
import { openRef } from './open-ref';

/**
 * What every list of datasets offers on a row (the explorer, RAG bots ▸ Questions): open, preview, run a collection with
 * it, copy, use in a test. The explorer adds what its folders and rename field need.
 */
export const datasetActions = (name: string, path = datasetPath(name)): NodeMenuCtx['on'] => ({
  open: () => void openRef({ kind: 'dataset', name }),
  revealFile: () => void call('workspace.revealFile', { path: datasetPath(name) }).catch(toastError),
  preview: () => useApp.getState().openIntent('dataset', { dataset: name, tab: 'preview' }),
  runWithDataset: () => useApp.getState().openIntent('collections', { run: true, dataPath: path }),
  copyPath: () => void copyText(datasetPath(name), 'the path'),
  useInTest: () => void copyText(datasetYaml(name), 'the dataset block for a test file'),
});
