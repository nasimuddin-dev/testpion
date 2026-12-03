import { useEffect, useState } from 'react';
import { call, on } from '../api';

/** A file of the workspace's datasets/ folder, as `datasets.list` answers. */
export interface DatasetChoice {
  path: string;
  name: string;
  rows?: number;
}

/** The datasets of the workspace, kept current (a file added, removed, another workspace opened). */
export function useDatasets(): DatasetChoice[] {
  const [datasets, setDatasets] = useState<DatasetChoice[]>([]);
  useEffect(() => {
    const load = () => void call<DatasetChoice[]>('datasets.list').then(setDatasets, () => setDatasets([]));
    load();
    return on<{ kind?: string; kinds?: string[]; method?: string }>('data.changed', (p) => (p?.kind === 'datasets' || !!p?.kinds?.includes('datasets') || p?.method === 'ws.open') && load());
  }, []);
  return datasets;
}
