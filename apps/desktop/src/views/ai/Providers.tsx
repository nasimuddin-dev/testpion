import { KeyRound, Plus, Save, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { PROVIDER_KINDS, PROVIDER_PRESETS, providerNeedsKey } from '@testpion/shared';
import { CountPill, treeKeys, withRefDefaults } from '../../components/TreeParts';
import { TreeRowShell } from '../../components/TreeRowShell';
import { ItemBreadcrumb } from '../../components/ItemBreadcrumb';
import { TrashDialog } from '../../components/TrashDialog';
import { useAreaMenu } from '../../components/AreaMenu';
import { buildNodeMenu, type NodeMenuCtx } from '../../lib/node-menu';
import { deleteWithUndo, removeToTrash } from '../../lib/undo-delete';
import { call } from '../../api';
import { useApp, attempt, toastError } from '../../store';
import type { ProviderConfig } from '../../types';
import { uid, plural } from '../../lib/format';
import { Badge, Button, Empty, Field, FilterInput, Input, PageHeader, Select, Split } from '../../components/ui';
import { inSettings } from '../../lib/ui-names';

/** kind, label, default base URL: the shared table, in the shape this view reads. */
const KINDS: Array<[ProviderConfig['kind'], string, string]> = PROVIDER_KINDS.map((k) => [k.kind, k.label, k.baseUrl]);

export function Providers({ providers, onSaved, focus }: { providers: ProviderConfig[]; onSaved(): void; focus?: { id: string; at: number } }) {
  const [list, setList] = useState<ProviderConfig[]>(providers);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [sel, setSel] = useState(focus?.id ?? providers[0]?.id);
  const keyField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focus) setSel(focus.id);
  }, [focus]);
  const [testing, setTesting] = useState(false);
  const env = useApp((s) => s.environment);
  useEffect(() => setList(providers), [providers]);
  const p = list.find((x) => x.id === sel);
  // the key field is focused once the provider's form is there (the list may still be loading when a link opens it)
  const focused = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!focus || focused.current === focus.at || p?.id !== focus.id) return;
    focused.current = focus.at;
    requestAnimationFrame(() => keyField.current?.focus());
  }, [focus, p?.id]);
  const upd = (patch: Partial<ProviderConfig>) => setList(list.map((x) => (x.id === sel ? { ...x, ...patch } : x)));
  const save = async (next = list) => {
    await attempt(async () => {
      await call('ai.saveProviders', { providers: next.map(({ hasKey: _h, ...x }) => x), keys });
      setKeys({});
      onSaved();
      useApp.getState().toast('Providers saved. API keys are stored in the OS credential store.', 'success');
    });
  };
  const addProvider = () => {
    const id = uid('prov-');
    setList([...list, { id, name: 'New provider', kind: 'openai-compatible', baseUrl: KINDS[0]![2] }]);
    setSel(id);
  };
  /**
   * A provider filled in from a preset (the usual ones, as the examples workspace has them): a cloud one is selected
   * with its key field focused, ready for the key; the offline demo needs no key and is saved at once.
   */
  const addPreset = async (preset: ProviderConfig) => {
    const taken = list.some((x) => x.id === preset.id);
    const next = { ...preset, id: taken ? uid('prov-') : preset.id };
    const all = [...list, next];
    setList(all);
    setSel(next.id);
    if (!providerNeedsKey(next)) return save(all);
    requestAnimationFrame(() => keyField.current?.focus());
  };
  const duplicateProvider = (x: ProviderConfig) => {
    const id = uid('prov-');
    // the copy has no stored API key: type one, or it uses the key reference
    const { hasKey: _h, ...rest } = x;
    setList([...list, { ...rest, id, name: `${x.name} copy` }]);
    setSel(id);
  };
  /** Delete a provider at once, with Undo (the list as it was comes back; a stored API key stays in the secret store). */
  const removeProvider = (x: ProviderConfig) => {
    const before = list;
    let back: (() => Promise<unknown>) | undefined;
    return deleteWithUndo({
      kind: 'provider',
      name: x.name,
      trash: true,
      focus: `providers:${x.id}`,
      note: 'Tests and prompts that use it fail until you choose another provider',
      run: async () => {
        const next = before.filter((y) => y.id !== x.id);
        // to Recently deleted, with its place in the list (its API key stays in the secret store)
        back = await removeToTrash({ kind: 'provider', providerId: x.id });
        setList(next);
        if (sel === x.id) setSel(next[0]?.id);
      },
      undo: async () => {
        await back?.();
        setList(before);
      },
    });
  };
  /** A provider's menu (lib/node-menu.ts): a built-in one lives in Settings; the others duplicate and delete (with Undo). */
  const providerMenu = (x: ProviderConfig): NodeMenuCtx =>
    (x as { builtIn?: boolean }).builtIn
      ? { name: x.name, on: { open: () => setSel(x.id), settings: () => useApp.getState().setView('settings') } }
      : { ref: { kind: 'provider', providerId: x.id }, name: x.name, on: { open: () => setSel(x.id), duplicate: () => duplicateProvider(x), delete: () => void removeProvider(x) } };
  const [trashOpen, setTrashOpen] = useState(false);
  /** The section's menu, on its header and on the blank part of the list. */
  const sectionMenu = (): NodeMenuCtx => ({ create: [{ label: 'Add provider', icon: <Plus size={14} />, onSelect: addProvider }], on: { recentlyDeleted: () => setTrashOpen(true) } });
  const area = useAreaMenu('section:provider', sectionMenu, 'Providers');
  const [filter, setFilter] = useState('');
  const kindName = (x: ProviderConfig) => KINDS.find((k) => k[0] === x.kind)?.[1] ?? x.kind;
  const f = filter.trim().toLowerCase();
  const shown = list.filter((x) => !f || `${x.name} ${kindName(x)}`.toLowerCase().includes(f));
  const test = async () => {
    if (!p) return;
    setTesting(true);
    try {
      await save();
      const models = await call<string[]>('ai.models', { providerId: p.id, environment: env });
      useApp.getState().toast(p.kind === 'a2a' ? `Connected to ${models[0]}` : `Connected — ${plural(models.length, 'model')} available`, 'success');
    } catch (e) {
      toastError(e, 'Connection failed');
    } finally {
      setTesting(false);
    }
  };
  return (
    <Split id="ai-providers" sidebar initial={26}>
      <div className="h-full flex flex-col bg-panel/50" onKeyDown={treeKeys}>
        <TreeRowShell kind="section:provider" nodeId="providers:section" label="Providers" header className="mx-0 pl-3 shrink-0" ctx={sectionMenu}>
          <span className="text-xs font-semibold truncate">Providers</span>
          {list.length > 0 && <CountPill n={list.length} />}
        </TreeRowShell>
        {list.length > 0 && (
          <div className="px-2 pb-2">
            <FilterInput className="w-full" placeholder="Filter providers" label="Filter providers" value={filter} onChange={setFilter} />
          </div>
        )}
        {area.menu}
        {trashOpen && <TrashDialog kinds={['provider']} onClose={() => setTrashOpen(false)} onRestored={(r) => (onSaved(), setSel(r.id))} />}
        <div className="flex-1 overflow-auto pb-2" role="tree" aria-label="Providers" onContextMenu={area.onContextMenu}>
          {!list.length && (
            <Empty icon={<Sparkles size={22} />} title="No providers" actions={[{ label: 'Add provider', icon: <Plus size={13} />, onClick: addProvider }]}>
              A provider is a model service your prompts and AI tests are sent to.
            </Empty>
          )}
          {list.length > 0 && !shown.length && <Empty title="No matches">Try another filter.</Empty>}
          {shown.map((x) => (
            <TreeRowShell key={x.id} kind="provider" nodeId={`providers:${x.id}`} label={x.name} tall active={sel === x.id} onClick={() => setSel(x.id)} onOpen={() => setSel(x.id)} ctx={() => providerMenu(x)} git={{ kind: 'provider', providerId: x.id }} className="pl-3">
              <span className="flex-1 min-w-0">
                <span className="text-sm flex items-center gap-2">
                  <span className="truncate">{x.name}</span>
                  {x.hasKey && <KeyRound size={11} className="text-warn shrink-0" aria-label="API key stored" />}
                  {(x as { builtIn?: boolean }).builtIn && <Badge>Settings</Badge>}
                </span>
                <span className="block text-xs text-muted truncate">
                  {KINDS.find((k) => k[0] === x.kind)?.[1]}
                  {!x.hasKey && x.needsKey && <span className="text-warn"> · needs an API key</span>}
                </span>
              </span>
            </TreeRowShell>
          ))}
        </div>
      </div>
      <div className="h-full overflow-auto">
        {p && <ItemBreadcrumb label="Where this provider is" crumbs={[{ label: 'Providers', view: 'ai' }]} name={p.name} />}
        {p && (p as { builtIn?: boolean }).builtIn ? (
          <div className="p-4 flex flex-col gap-3 max-w-2xl">
            <PageHeader help="ai-testing/overview#providers" icon={<Sparkles size={18} />} title={p.name} subtitle="Built in: the assistant's Claude key from Settings" />
            <p className="text-sm text-muted">
              This provider uses the Anthropic API key saved in <b>{inSettings('assistant')}</b> (kept in the OS secret store). It is available in every workspace; tests and prompts refer to it as <code>claude-app</code>.
            </p>
            <div className="text-sm">
              Model: <span className="mono">{p.defaultModel}</span>
            </div>
            <div className="flex gap-2">
              <Button onClick={() => useApp.getState().setView('settings')}>Open settings</Button>
              <Button variant="primary" loading={testing} onClick={() => void test()}>
                Test connection
              </Button>
            </div>
          </div>
        ) : p ? (
          <div className="p-4 flex flex-col gap-3 max-w-2xl">
            <PageHeader
              help="ai-testing/overview#providers"
              icon={<Sparkles size={18} />}
              title={p.name}
              subtitle={`${KINDS.find((k) => k[0] === p.kind)?.[1] ?? p.kind}${p.hasKey ? ' · API key stored' : ''}`}
              actions={
                <>
                  <Button size="sm" onClick={() => void test()} loading={testing}>
                    Test connection
                  </Button>
                  <Button size="sm" variant="primary" icon={<Save size={13} />} onClick={() => void save()}>
                    Save
                  </Button>
                </>
              }
              menuLabel="More provider actions"
              // the page's own menu: the provider's, without Open (this is it)
              menu={buildNodeMenu('provider', withRefDefaults({ ...providerMenu(p), on: { ...providerMenu(p).on, open: undefined } }, 'provider'))}
            />
            <div className="grid grid-cols-2 gap-3">
              <Field label="Name">
                <Input value={p.name} onChange={(e) => upd({ name: e.target.value })} />
              </Field>
              <Field label="Kind">
                <Select value={p.kind} onChange={(e) => upd({ kind: e.target.value as ProviderConfig['kind'], baseUrl: KINDS.find((k) => k[0] === e.target.value)![2] })}>
                  {KINDS.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field label="Base URL" hint={{ 'azure-openai': 'Include the deployment path; set the API version below.', vertex: 'Names your Google Cloud project and region; a wrong one answers with 403 or 404.', a2a: 'Where the agent runs (its card is read from /.well-known/agent-card.json), or the address of its card.' }[p.kind as string]}>
              <Input className="mono" value={p.baseUrl} onChange={(e) => upd({ baseUrl: e.target.value })} />
            </Field>
            {p.kind !== 'mock' && (
              <Field label="API key" hint={p.hasKey ? 'A key is stored in the OS credential store. Type to replace it.' : 'Stored encrypted in the OS credential store — never in workspace files. You can also reference {{$env.NAME}} in the field below.'}>
                <Input ref={keyField} type="password" aria-label="API key" placeholder={p.hasKey ? '••••••••••••' : ({ bedrock: 'accessKeyId:secretAccessKey[:sessionToken] or a Bedrock API key', vertex: 'The service account\'s JSON key (the whole file), or an access token', a2a: 'Only when the agent asks for one' }[p.kind as string] ?? 'sk-…')} value={keys[p.id] ?? ''} onChange={(e) => setKeys({ ...keys, [p.id]: e.target.value })} />
              </Field>
            )}
            {p.kind !== 'mock' && (
              <Field label="API key reference (advanced)" hint="Leave empty to use the stored key. CI: {{$env.OPENAI_API_KEY}} or TESTPION_SECRET_PROVIDER_<ID>_APIKEY.">
                <Input className="mono" value={p.apiKey?.includes('$secret') ? '' : p.apiKey ?? ''} onChange={(e) => upd({ apiKey: e.target.value || undefined })} placeholder="{{$env.MY_KEY}}" />
              </Field>
            )}
            {p.kind !== 'a2a' && (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Default model">
                <Input className="mono" value={p.defaultModel ?? ''} onChange={(e) => upd({ defaultModel: e.target.value || undefined })} />
              </Field>
              <Field label="Embedding model">
                <Input className="mono" value={p.embeddingModel ?? ''} onChange={(e) => upd({ embeddingModel: e.target.value || undefined })} />
              </Field>
              {p.kind === 'bedrock' && (
                <Field label="AWS region" hint="Used to sign requests; defaults to the region in the base URL.">
                  <Input className="mono" value={p.region ?? ''} placeholder="us-east-1" onChange={(e) => upd({ region: e.target.value || undefined, ...(e.target.value && /bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com/.test(p.baseUrl) ? { baseUrl: `https://bedrock-runtime.${e.target.value}.amazonaws.com` } : {}) })} />
                </Field>
              )}
              {(p.kind === 'azure-openai' || p.kind === 'anthropic') && (
                <Field label="API version">
                  <Input className="mono" value={p.apiVersion ?? ''} placeholder={p.kind === 'anthropic' ? '2023-06-01' : '2024-10-21'} onChange={(e) => upd({ apiVersion: e.target.value || undefined })} />
                </Field>
              )}
            </div>
            )}
            <div className="font-medium text-sm mt-2">Rate limits</div>
            <div className="grid grid-cols-4 gap-2">
              {(['requestsPerSecond', 'requestsPerMinute', 'tokensPerMinute', 'concurrency'] as const).map((k) => (
                <Field key={k} label={{ requestsPerSecond: 'Req/sec', requestsPerMinute: 'Req/min', tokensPerMinute: 'Tokens/min', concurrency: 'Concurrency' }[k]}>
                  <Input type="number" value={p.rateLimit?.[k] ?? ''} onChange={(e) => upd({ rateLimit: { ...p.rateLimit, [k]: e.target.value ? Number(e.target.value) : undefined } })} />
                </Field>
              ))}
            </div>
            <p className="text-xs text-muted">Cloud providers need network access; prompts are only sent to the provider you select.</p>
          </div>
        ) : (
          // nothing selected: in a workspace without providers, what a provider is and the usual ones one click away
          <Empty
            icon={<Sparkles size={26} />}
            title={list.length ? 'Select a provider' : 'Connect a model to test with'}
            actions={[
              ...PROVIDER_PRESETS.map((x) => ({
                label: providerNeedsKey(x) ? x.name : `${x.name} (no key)`,
                icon: <Plus size={12} />,
                primary: !providerNeedsKey(x),
                onClick: () => void addPreset(x),
                title: providerNeedsKey(x) ? `Adds ${x.name}; paste its API key, Save, then Test connection` : 'No key, no network: answers from rules, for trying things out',
              })),
              { label: 'Something else…', icon: <Plus size={12} />, primary: false, onClick: addProvider, title: 'Any OpenAI-compatible server (vLLM, LM Studio, OpenRouter), Azure OpenAI, Google Vertex AI, Amazon Bedrock or an A2A agent' },
              // the assistant's Claude key (Settings) shows here in every workspace
              ...(!list.some((x) => (x as { builtIn?: boolean }).builtIn)
                ? [{ label: "Claude key in Settings…", icon: <Sparkles size={12} />, primary: false, onClick: () => useApp.getState().setView('settings'), title: "Save the assistant's Claude key in Settings: it then appears here in every workspace" }]
                : []),
            ]}
            steps={[
              'Add a provider above (the offline demo works at once).',
              <>
                Paste its API key and <b>Save</b>: the key goes to the OS secret store, never into the workspace.
              </>,
              <>
                <b>Test connection</b> lists the models the key can use.
              </>,
              <>
                Try it in the <b>Playground</b>, compare models, or use it in tests as <span className="mono">model: {'{'} provider: &lt;id&gt; {'}'}</span>.
              </>,
            ]}
          >
            {list.length
              ? 'Pick one on the left to see its settings, or add one of the usual ones.'
              : 'A provider is where the Playground, evaluations and AI tests send their prompts. Add the ones you use; the offline demo needs neither a key nor a network.'}
          </Empty>
        )}
      </div>
    </Split>
  );
}
