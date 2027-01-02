import { AI_TAB_NAME, VIEW_NAME, where } from '../lib/ui-names';
import { StoragePanel } from '../components/StoragePanel';
import { AgentsPanel } from '../components/AgentsPanel';
import { ScriptTrustPanel } from '../components/ScriptTrustPanel';
import { KeyboardSettings } from '../components/KeyboardSettings';
import { AiSettingsPanel } from '../components/ai/AiSettingsPanel';
import { Plus, Save, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { asError, bridge, call } from '../api';
import { openDocs } from '../lib/docs-link';
import { pickTextFile } from '../lib/files';
import { toastError, useApp } from '../store';
import { useIntent, useLeaveGuard, useSaveShortcut } from '../hooks';
import { useUnsaved } from '../lib/unsaved-work';
import type { AppSettings, PriceEntry, ProviderConfig } from '../types';
import { checkForUpdates } from '../updates';
import { NETWORK_DISCLOSURES } from '../lib/network-disclosures';
import { SideTabs } from '../components/SideTabs';
import { Badge, Bar, Button, ErrorNote, Field, HelpLink, IconButton, Input, ListInput, NamedOptions, Segmented, Select, Textarea, Toggle } from '../components/ui';
import { OutputActions } from '../components/output/OutputFrame';
import { SettingsSearch } from '../components/SettingsSearch';
import { SettingsTransfer } from '../components/SettingsTransfer';
import { SETTINGS_GROUPS, SETTINGS_SCOPE, SETTINGS_TABS, type SettingsTabId } from '../lib/settings-index';
import { diagnosticsOutputSpec } from '../components/output/diagnostics-specs';

type Tab = SettingsTabId;

/** A size in MB that can be cleared and retyped: only a number above 0 is taken, and the box shows it again when left. */
function MegabytesInput({ bytes, onBytes }: { bytes: number; onBytes(bytes: number): void }) {
  const [text, setText] = useState<string>();
  return (
    <Input
      type="number"
      step="0.5"
      value={text ?? bytes / 1024 / 1024}
      onChange={(e) => {
        setText(e.target.value);
        if (Number(e.target.value) > 0) onBytes(Math.max(0.1, Number(e.target.value)) * 1024 * 1024);
      }}
      onBlur={() => setText(undefined)}
    />
  );
}

export function SettingsView() {
  const settings = useApp((s) => s.settings);
  const info = useApp((s) => s.info);
  const ws = useApp((s) => s.workspace);
  const [s, setS] = useState<AppSettings | undefined>(settings);
  const [tab, setTab] = useState<Tab>('appearance');
  const diagnosticsSpec = useMemo(
    () => diagnosticsOutputSpec({ appVersion: info?.appVersion, version: info?.version, electron: info?.electron, node: info?.node, platform: navigator.platform, metaBackend: info?.metaBackend, secretBackend: info?.secretBackend, workspacePath: ws?.path, theme: s?.theme ?? 'system', proxy: s?.proxy?.mode ?? 'env' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the settings draft only changes the theme and proxy lines
    [info, ws?.path, s?.theme, s?.proxy?.mode],
  );
  // other views open a tab directly, e.g. the assistant's "Set up" button; AI Lab's "Set a price…" adds a row for its model
  useIntent(
    'settings',
    (p?: { tab?: Tab; addPrice?: { provider: string; model: string } }) => {
      if (p?.tab) setTab(p.tab);
      const add = p?.addPrice;
      if (add)
        setS((cur) =>
          cur && !cur.pricing.some((x) => x.provider === add.provider && x.model === add.model)
            ? { ...cur, pricing: [...cur.pricing, { provider: add.provider, model: add.model, inputPerMillion: 0, outputPerMillion: 0, version: new Date().toISOString().slice(0, 10) }] }
            : cur,
        );
    },
    'settings-tab',
  );
  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  // the fields changed here and not saved yet: settings saved elsewhere meanwhile (the rail, key bindings, a workspace
  // opened) show up without losing them, and Save writes only these over the latest settings
  const dirty = useRef(new Set<keyof AppSettings>());
  // how many fields changed since the last save: Save is enabled by it, and leaving the view asks while it is above 0
  const [changed, setChanged] = useState(0);
  useEffect(() => setS((cur) => (cur && settings ? { ...settings, ...Object.fromEntries([...dirty.current].map((k) => [k, cur[k]])) } : settings)), [settings]);
  useEffect(() => {
    void call<ProviderConfig[]>('ai.providers').then(setProviders);
  }, []);
  const save = () => {
    if (!s || !dirty.current.size) return Promise.resolve();
    return useApp
      .getState()
      .saveSettings({ ...(useApp.getState().settings ?? s), ...Object.fromEntries([...dirty.current].map((k) => [k, s[k]])) })
      .then(
        () => (dirty.current.clear(), setChanged(0), useApp.getState().toast('Settings saved', 'success')),
        (e) => toastError(e),
      );
  };
  useSaveShortcut('settings', () => void save());
  useLeaveGuard('settings', changed > 0, 'The settings', undefined, () => (dirty.current.clear(), setChanged(0), setS(useApp.getState().settings ?? settings)));
  // closing the window or opening another workspace asks too (lib/unsaved-work.ts)
  useUnsaved('settings', changed > 0, 'the settings', { view: 'settings', volatile: true });
  if (!s) return null;
  const set = (p: Partial<AppSettings>) => {
    for (const k of Object.keys(p)) dirty.current.add(k as keyof AppSettings);
    setChanged(dirty.current.size);
    setS({ ...s, ...p });
  };
  const setPrice = (i: number, p: Partial<PriceEntry>) => set({ pricing: s.pricing.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  return (
    <div className="h-full flex min-h-0">
      <div className="w-52 shrink-0 border-r border-line bg-panel">
        <SideTabs label="Settings" value={tab} onChange={setTab} groups={SETTINGS_GROUPS} />
      </div>
      <div className="flex-1 min-w-0 flex flex-col">
        <Bar className="px-6">
          <h2 className="text-sm font-semibold truncate mr-auto">{SETTINGS_TABS.find((t) => t.id === tab)!.label}</h2>
          {tab !== 'agents' && tab !== 'keyboard' && (
            <Button size="sm" variant="primary" icon={<Save size={12} />} onClick={() => void save()} disabled={!changed} reason="Nothing changed yet" title="Save settings (Ctrl+S)">
              Save settings
            </Button>
          )}
        </Bar>
      <div className="flex-1 overflow-auto px-6 py-5">
        <div className="max-w-3xl flex flex-col gap-4">
          <SettingsSearch onGo={setTab} />
          <p className="text-xs text-muted -mt-2" data-settings-scope="">
            {SETTINGS_SCOPE[tab]}
          </p>
          {tab === 'appearance' && (
            <>
              <Field label="Theme">
                <Select value={s.theme} onChange={(e) => set({ theme: e.target.value as AppSettings['theme'] })}>
                  <option value="system">System</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </Select>
              </Field>
              <Field as="group" label="Density" hint="Compact fits more rows and fields on screen: smaller spacing, row heights and small text everywhere. For this computer.">
                <Segmented
                  label="Density"
                  value={s.density ?? 'comfortable'}
                  onChange={(density) => set({ density })}
                  options={[
                    { value: 'comfortable', label: 'Comfortable' },
                    { value: 'compact', label: 'Compact' },
                  ]}
                />
              </Field>
              <Toggle
                checked={!!s.screenPrivacy}
                onChange={(screenPrivacy) => set({ screenPrivacy })}
                label="Hide secrets on the screen"
                title="Secret values, tokens and cookies are covered until you click one (it shows for ten seconds). For a shared screen. Also in the status bar."
              />
              <Field label="Response layout" hint="Where the response goes in the HTTP, GraphQL, gRPC and MCP editors. Auto puts it beside the request when there is room. Also: the layout button at the right of the tabs.">
                <Select value={s.responseLayout ?? 'auto'} onChange={(e) => set({ responseLayout: e.target.value as AppSettings['responseLayout'] })}>
                  <option value="auto">Auto (side by side when there is room)</option>
                  <option value="side">Side by side</option>
                  <option value="below">Response below</option>
                </Select>
              </Field>
              <Field label={`Font size (${s.fontSize}px)`}>
                <input type="range" min={11} max={20} value={s.fontSize} onChange={(e) => set({ fontSize: Number(e.target.value) })} />
              </Field>
              <Toggle checked={s.reducedMotion} onChange={(reducedMotion) => set({ reducedMotion })} label="Reduce motion" />
              <Toggle checked={s.notifyRunFinished !== false} onChange={(notifyRunFinished) => set({ notifyRunFinished })} label="Notify me when a run finishes while TestPion is in the background" />
              {bridge.kind === 'electron' && info?.platform !== 'darwin' && (
                <Toggle checked={s.keepInTray === true} onChange={(keepInTray) => set({ keepInTray })} label="Keep running when I close the window: Monitors and mock servers go on, with an icon beside the clock" />
              )}
              <p className="text-xs text-muted">
                Keyboard shortcuts: every one, and changing their keys, in{' '}
                <button className="text-accent hover:underline" onClick={() => setTab('keyboard')}>
                  Keyboard
                </button>
                .
              </p>
            </>
          )}
          {tab === 'requests' && (
            <>
              <Field label="Default timeout (ms)" hint="How long a request or a test may take before it is stopped, in milliseconds, unless the request or test sets its own. 30000 (30 seconds) unless changed; 0 waits forever.">
                <Input type="number" min={0} step={1000} placeholder="30000" value={s.defaultTimeoutMs} onChange={(e) => set({ defaultTimeoutMs: Math.max(0, Math.round(Number(e.target.value) || 0)) })} />
              </Field>
              <Field label="Maximum response preview (MB)" hint="Larger bodies are streamed to disk and truncated in the viewer; use the download arrow on the response bar for the full body.">
                <MegabytesInput bytes={s.maxPreviewBytes} onBytes={(maxPreviewBytes) => set({ maxPreviewBytes })} />
              </Field>
              <Toggle checked={s.confirmUnresolvedSend !== false} onChange={(confirmUnresolvedSend) => set({ confirmUnresolvedSend })} label="Ask before sending a request that changes data with a variable that has no value" />
              <Field label="Log level" hint="Secrets are redacted at every level, so DEBUG/TRACE are safe to enable.">
                <Select value={s.logLevel} onChange={(e) => set({ logLevel: e.target.value as AppSettings['logLevel'] })}>
                  {['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'].map((l) => (
                    <option key={l}>{l}</option>
                  ))}
                </Select>
              </Field>
            </>
          )}
          {tab === 'git' && (
            <Field label="Fetch in the background every (minutes)" hint="While a workspace in git with a remote is open, TestPion fetches quietly (it never asks you to sign in) and the Git view shows when your team pushed commits, so you pull before pushing. 0 turns it off. It runs for workspaces you have pushed from on this computer, not for a repository you only cloned.">
              <Input type="number" min={0} max={1440} aria-label="Background fetch minutes" value={s.git?.autoFetchMinutes ?? 5} onChange={(e) => set({ git: { ...s.git, autoFetchMinutes: Math.max(0, Math.round(Number(e.target.value) || 0)) } })} />
            </Field>
          )}
          {tab === 'git' && (
            <Field label="Your teams" hint="The teams you are in, as CODEOWNERS names them (@org/payments), comma separated: a comment that mentions one of them is for you (first on Home, and a message when it arrives). For this computer.">
              <ListInput aria-label="Your teams" placeholder="@org/payments, @org/qa" value={s.git?.teams ?? []} onValue={(teams) => set({ git: { ...s.git, teams } })} data-settings-teams />
            </Field>
          )}
          {tab === 'git' && (
            <Field
              label="Pull my team's commits by itself"
              hint={
                (s.git?.autoFetchMinutes ?? 5) === 0
                  ? 'Turn the background fetch on first (above): a pull by itself needs it to find your team’s commits.'
                  : 'When the background fetch finds new commits and this workspace has no changes of yours, TestPion pulls them and reloads what changed, and says who changed what. It only ever fast-forwards: with changes of yours, or commits you have not pushed, it does nothing and the Git view offers Pull as before.'
              }
            >
              <Toggle checked={!!s.git?.autoPull} onChange={(autoPull) => set({ git: { ...s.git, autoPull } })} label="Pull when my workspace has no changes of mine" data-git-auto-pull="" />
            </Field>
          )}
          {tab === 'proxy' && <ProxySettings value={s.proxy ?? { mode: 'env' }} onChange={(proxy) => set({ proxy })} />}
          {tab === 'certificates' && <CertificateSettings value={s.tls ?? {}} onChange={(tls) => set({ tls })} />}
          {tab === 'privacy' && (
            <>
              <Field label="Always-redacted field names" hint="Matched case-insensitively (and as suffixes, e.g. accessToken) in logs, traces, history, reports and exports.">
                <ListInput lines className="field mono min-h-28" value={s.redactFields} onValue={(redactFields) => set({ redactFields })} />
              </Field>
              <Field
                label="OS environment variables requests may read"
                hint="One name per line. {{$env.NAME}} works only for these: a collection someone shares with you, or one you import, could otherwise read any variable of this computer (cloud keys, tokens) and send it anywhere when run. The CLI reads all of them, as CI pipelines expect."
              >
                <ListInput lines className="field mono min-h-20" placeholder={'e.g.\nAPI_BASE_URL\nSTAGING_TOKEN'} value={s.envVariables ?? []} onValue={(envVariables) => set({ envVariables })} />
              </Field>
              <div className="rounded-md border border-line p-3 text-sm flex flex-col gap-2" data-network-disclosures>
                <div className="font-medium">What leaves this computer</div>
                <p className="text-muted">There is no telemetry and no account. Besides the requests you send, TestPion makes only these calls:</p>
                {NETWORK_DISCLOSURES.map((d) => (
                  <div key={d.id} className="flex flex-col gap-0.5" data-disclosure={d.id}>
                    <div className="font-medium">{d.title}</div>
                    <p className="text-muted">
                      To {d.to}. Carries: {d.carries} {d.when} Off: {d.off}.
                    </p>
                    {d.id === 'updates' && <Toggle checked={s.checkForUpdates !== false} onChange={(checkForUpdates) => set({ checkForUpdates })} label="Check for updates when the app starts" />}
                  </div>
                ))}
              </div>
              <ScriptTrustPanel />
              <div className="rounded-md border border-line p-3 text-sm flex flex-col gap-1">
                <div className="font-medium">Secret storage</div>
                <p className="text-muted">
                  Secrets are stored using <b>{info?.secretBackend}</b>. Workspace files only contain references, so workspaces are safe to commit to git.
                </p>
              </div>
              <div className="rounded-md border border-line p-3 text-sm flex flex-col gap-1">
                <div className="font-medium">Script sandbox</div>
                <p className="text-muted">Pre-request and test scripts run in an isolated QuickJS (WebAssembly) interpreter with time and memory limits and no filesystem, network or process access.</p>
              </div>
            </>
          )}
          {tab === 'pricing' && (
            <>
              <HelpLink page="ai-testing/model-pricing" what="Model pricing" className="self-start" />
              <p className="text-sm text-muted">
                Estimated cost = input tokens × input price + output tokens × output price. Prices change — enter the current prices from your provider and bump the version when they change. Reports record which price
                version was used. No prices are built in. A price for a model (<span className="mono">gpt-4o-mini</span>) also applies to its dated versions (
                <span className="mono">gpt-4o-mini-2024-07-18</span>); then press <b>Save settings</b>.
              </p>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted">
                    <th className="py-1">Provider (name, or * for any)</th>
                    <th>Model (name; * matches a family)</th>
                    <th>Input $/1M</th>
                    <th>Output $/1M</th>
                    <th>Version</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {s.pricing.map((p, i) => (
                    <tr key={i}>
                      <td className="pr-1 py-0.5">
                        <Input className="w-full" value={p.provider} onChange={(e) => setPrice(i, { provider: e.target.value })} />
                      </td>
                      <td className="pr-1">
                        <Input className="w-full mono" value={p.model} onChange={(e) => setPrice(i, { model: e.target.value })} />
                      </td>
                      <td className="pr-1">
                        <Input className="w-24" type="number" step="0.01" value={p.inputPerMillion} onChange={(e) => setPrice(i, { inputPerMillion: Number(e.target.value) })} />
                      </td>
                      <td className="pr-1">
                        <Input className="w-24" type="number" step="0.01" value={p.outputPerMillion} onChange={(e) => setPrice(i, { outputPerMillion: Number(e.target.value) })} />
                      </td>
                      <td className="pr-1">
                        <Input className="w-28" value={p.version} onChange={(e) => setPrice(i, { version: e.target.value })} />
                      </td>
                      <td>
                        <IconButton label="Remove" onClick={() => set({ pricing: s.pricing.filter((_, j) => j !== i) })}>
                          <Trash2 />
                        </IconButton>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div>
                <Button size="sm" icon={<Plus size={12} />} onClick={() => set({ pricing: [...s.pricing, { provider: '*', model: '*', inputPerMillion: 0, outputPerMillion: 0, version: new Date().toISOString().slice(0, 10) }] })}>
                  Add price
                </Button>
              </div>
            </>
          )}
          {tab === 'keyboard' && <KeyboardSettings />}
          {tab === 'storage' && (
            <>
              <div className="grid grid-cols-2 gap-3 max-w-xl">
                <Field label="Keep the newest runs" hint="Older runs are deleted when a workspace opens. 500 unless changed; 0 keeps all.">
                  <Input type="number" min={0} placeholder="500" aria-label="Runs to keep" value={s.retention?.keepRuns ?? ''} onChange={(e) => set({ retention: { ...s.retention, keepRuns: e.target.value.trim() === '' ? undefined : Math.max(0, Math.round(Number(e.target.value) || 0)) } })} />
                </Field>
                <Field label="Keep runs for (days)" hint="Runs older than this are deleted too. 90 unless changed; 0 keeps any age.">
                  <Input type="number" min={0} placeholder="90" aria-label="Days to keep runs" value={s.retention?.keepDays ?? ''} onChange={(e) => set({ retention: { ...s.retention, keepDays: e.target.value.trim() === '' ? undefined : Math.max(0, Math.round(Number(e.target.value) || 0)) } })} />
                </Field>
              </div>
              <StoragePanel />
            </>
          )}
          {tab === 'agents' && <AgentsPanel />}
          {tab === 'load' && (
            <>
              <Toggle checked={s.loadTesting.allowRemoteHosts} onChange={(allowRemoteHosts) => set({ loadTesting: { ...s.loadTesting, allowRemoteHosts } })} label="Allow load tests against remote (non-local) hosts by default" />
              <Field label="Maximum virtual users" hint="A load test asking for more virtual users than this is refused before it starts: a guard against overloading this computer or the API by a typo. 200 unless changed.">
                <Input type="number" min={1} placeholder="200" value={s.loadTesting.maxVirtualUsers} onChange={(e) => set({ loadTesting: { ...s.loadTesting, maxVirtualUsers: Math.max(1, Math.round(Number(e.target.value) || 1)) } })} />
              </Field>
              <p className="text-xs text-muted">Environments marked as production always require an explicit per-run opt-in.</p>
            </>
          )}
          {tab === 'assistant' && <AssistantSettings s={s} set={set} providers={providers} />}
          {tab === 'about' && (
            <div className="text-sm flex flex-col gap-2">
              <div className="text-lg font-semibold">TestPion {info?.appVersion}</div>
              <div className="flex items-center gap-3 flex-wrap">
                <Toggle checked={s.checkForUpdates !== false} onChange={(checkForUpdates) => set({ checkForUpdates })} label="Check for updates when the app starts" />
                <Button size="sm" onClick={() => void checkForUpdates({ manual: true })}>
                  Check now
                </Button>
              </div>
              <Field label="Versions to offer" hint="Test versions come out before a finished one, to try what is new. They can have faults: keep your workspaces in git.">
                <Select value={s.updateChannel ?? 'stable'} onChange={(e) => set({ updateChannel: e.target.value as AppSettings['updateChannel'] })}>
                  <option value="stable">Finished versions</option>
                  <option value="beta">Test versions too (beta)</option>
                </Select>
              </Field>
              <p className="text-xs text-muted">
                A new version gives you trouble?{' '}
                <button className="text-accent hover:underline" onClick={() => openDocs('getting-started/installation#earlier')}>
                  Go back to an earlier version
                </button>
                : how, and what to know first.
              </p>
              <p className="text-xs text-muted">
                {info?.canUpdateInPlace
                  ? 'Updates are downloaded from GitHub, verified and installed in place; the app restarts.'
                  : 'New versions are announced at startup and link to the download page (in-place updates need the Windows installer or the Linux AppImage).'}{' '}
                Remember to save settings after changing the toggle.
              </p>
              <div>
                Engine <Badge>{info?.version}</Badge> {info?.electron && <Badge>Electron {info.electron}</Badge>} {info?.node && <Badge>Node {info.node}</Badge>}
              </div>
              <div>Workspace: <span className="mono">{ws?.path}</span></div>
              <div>Metadata store: {info?.metaBackend}</div>
              <div>Secret storage: {info?.secretBackend}</div>
              {!!ws?.migrations.length && <div>Migrations applied on open: {ws.migrations.join(', ')}</div>}
              <div className="text-muted">Available check types: {info?.checkTypes.join(', ')}</div>
              <SettingsTransfer unsaved={changed > 0} />
              <div>
                <span className="inline-flex align-middle" data-output="settings.diagnostics" title="For a bug report: versions and storage backends as text or JSON, or the full bundle as a ZIP (settings without secrets, the last 500 log records, workspace size, slowest calls). Home folders and tokens are masked.">
                  <OutputActions spec={diagnosticsSpec} />
                </span>
                <Button size="sm" className="ml-2" onClick={() => useApp.getState().set({ feedback: {} })}>
                  Send feedback or report a problem
                </Button>
                <span className="text-xs text-muted ml-2">From a terminal: testpion doctor</span>
              </div>
            </div>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}

interface ProxyInfo {
  passwordSet: boolean;
  env: { HTTP_PROXY?: string; HTTPS_PROXY?: string; ALL_PROXY?: string; NO_PROXY?: string };
}

/** Outbound proxy: the environment variables (default), a custom proxy, a PAC file, or none. The password goes to the secret store. */
function ProxySettings({ value, onChange }: { value: NonNullable<AppSettings['proxy']>; onChange(v: NonNullable<AppSettings['proxy']>): void }) {
  const [info, setInfo] = useState<ProxyInfo>();
  const [password, setPassword] = useState('');
  const [address, setAddress] = useState('');
  const [answer, setAnswer] = useState<{ text: string; failed?: boolean }>();
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    try {
      const r = await call<{ url: string; proxy?: string }>('settings.proxyFor', { url: address, proxy: value });
      setAnswer({ text: r.proxy ? `${r.url} goes through ${r.proxy}` : `${r.url} is reached directly` });
    } catch (e) {
      setAnswer({ text: (e as Error).message, failed: true });
    } finally {
      setChecking(false);
    }
  };
  const load = () => void call<ProxyInfo>('settings.proxyInfo').then(setInfo);
  useEffect(load, []);
  const savePassword = async (pw: string) => {
    await call('settings.setProxyPassword', { password: pw });
    setPassword('');
    load();
    useApp.getState().toast(pw ? 'Proxy password saved in the secret store' : 'Proxy password removed', 'success');
  };
  const env = info?.env ?? {};
  const envProxy = env.HTTPS_PROXY ?? env.HTTP_PROXY ?? env.ALL_PROXY;
  const option = (mode: typeof value.mode, title: string, text: string) => (
    <label className="flex items-start gap-2 cursor-pointer">
      <input type="radio" name="proxy-mode" className="mt-1" checked={value.mode === mode} onChange={() => onChange({ ...value, mode })} />
      <span>
        <span className="font-medium">{title}</span>
        <span className="block text-sm text-muted">{text}</span>
      </span>
    </label>
  );
  return (
    <>
      <div className="flex flex-col gap-3">
        {option('env', 'Use the environment variables', envProxy ? `They are set on this computer: ${envProxy}${env.NO_PROXY ? `, except ${env.NO_PROXY}` : ''}.` : 'HTTP_PROXY, HTTPS_PROXY, ALL_PROXY and NO_PROXY, like curl. None are set on this computer, so requests go direct.')}
        {option('custom', 'Use this proxy', 'For requests, OAuth token calls, AI providers, MCP over HTTP, WebSocket and datasets.')}
        {option('pac', 'Use a PAC file', 'A proxy auto-configuration file from your company names the proxy of each address.')}
        {option('off', "Don't use a proxy", 'Connect directly, even when the environment variables are set.')}
      </div>
      {(value.mode === 'custom' || value.mode === 'pac') && (
        <div className="flex flex-col gap-3 pl-6">
          {value.mode === 'pac' && (
            <Field label="PAC file" hint="Its address (http or https) or its path on this computer. The file is a script: it runs apart from TestPion, without files or network, and sees only the scheme, host and port of an address.">
              <Input className="mono" data-testid="pac-url" placeholder="http://proxy.example.com/proxy.pac" value={value.pacUrl ?? ''} onChange={(e) => onChange({ ...value, pacUrl: e.target.value || undefined })} />
            </Field>
          )}
          {value.mode === 'custom' && (
            <>
              <Field label="Proxy URL" hint="http://, https://, or a SOCKS proxy: socks5h:// and socks4a:// let the proxy resolve names, socks5:// and socks4:// resolve them on this computer.">
                <Input className="mono" placeholder="http://proxy.example.com:8080" value={value.url ?? ''} onChange={(e) => onChange({ ...value, url: e.target.value })} />
              </Field>
              <Field label="Bypass the proxy for" hint="Comma separated, like NO_PROXY: host names (subdomains included), .domain suffixes, host:port, IP addresses, or * for everything.">
                <Input className="mono" placeholder="localhost, 127.0.0.1, .internal.example.com" value={value.bypass ?? ''} onChange={(e) => onChange({ ...value, bypass: e.target.value })} />
              </Field>
            </>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="User name (optional)" hint={value.mode === 'pac' ? 'Sent, with the password, to the proxies the file names.' : undefined}>
              <Input value={value.username ?? ''} autoComplete="off" onChange={(e) => onChange({ ...value, username: e.target.value || undefined })} />
            </Field>
            <Field label="Password" hint={info?.passwordSet ? 'A password is saved in the secret store.' : 'Saved in the OS secret store, never in settings.'}>
              <div className="flex gap-2">
                <Input type="password" autoComplete="new-password" value={password} placeholder={info?.passwordSet ? '••••••••' : ''} onChange={(e) => setPassword(e.target.value)} />
                <Button disabled={!password} reason="Enter the password first" onClick={() => void savePassword(password)}>
                  Save
                </Button>
                {info?.passwordSet && (
                  <Button variant="ghost" onClick={() => void savePassword('')}>
                    Remove
                  </Button>
                )}
              </div>
            </Field>
          </div>
        </div>
      )}
      <Field label="Host addresses" hint="Send requests for a name to another address, like curl --resolve or a hosts file only TestPion reads: name=address, comma separated. The URL, the Host header and the TLS name stay. Direct connections only: a proxy resolves names itself.">
        <Input className="mono" data-testid="host-addresses" placeholder="api.example.com=10.0.0.5, *.shop.example=staging.internal" value={value.hosts ?? ''} onChange={(e) => onChange({ ...value, hosts: e.target.value || undefined })} />
      </Field>
      <Field label="Which proxy does an address use?" hint="Asked with the settings above, also before they are saved. Nothing is sent to the address.">
        <div className="flex gap-2">
          <Input className="mono flex-1" data-testid="proxy-check-url" placeholder="https://api.example.com" value={address} onChange={(e) => setAddress(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && address.trim() && void check()} />
          <Button loading={checking} disabled={!address.trim()} reason="Enter an address first" onClick={() => void check()}>
            Check
          </Button>
        </div>
      </Field>
      {answer && (
        <p role="status" data-testid="proxy-check-answer" className={`text-sm break-words ${answer.failed ? 'text-bad' : 'text-muted'}`}>
          {answer.text}
        </p>
      )}
      <p className="text-xs text-muted">A request's own proxy (request Settings) wins over this. WebSocket and Socket.IO connections use it too; gRPC reads the environment variables itself. The CLI uses the environment variables, or the PAC file in TESTPION_PAC (TESTPION_NO_PROXY=1 turns both off).</p>
    </>
  );
}

interface CertInfo {
  subject: string;
  issuer: string;
  validTo: string;
  expired: boolean;
  ca: boolean;
}

/** Certificate authorities HTTPS trusts besides the built-in list (corporate roots, private CAs). */
function CertificateSettings({ value, onChange }: { value: NonNullable<AppSettings['tls']>; onChange(v: NonNullable<AppSettings['tls']>): void }) {
  const [certs, setCerts] = useState<CertInfo[]>([]);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const t = setTimeout(() => {
      if (!value.extraCa?.trim()) return (setCerts([]), setError(undefined));
      call<CertInfo[]>('settings.describeCertificates', { pem: value.extraCa }).then(
        (c) => (setCerts(c), setError(c.length ? undefined : 'No "-----BEGIN CERTIFICATE-----" block found.')),
        (e) => (setCerts([]), setError(asError(e).message)),
      );
    }, 300);
    return () => clearTimeout(t);
  }, [value.extraCa]);
  const load = async () => {
    const f = await pickTextFile('.pem,.crt,.cer');
    if (f) onChange({ ...value, extraCa: [value.extraCa?.trim(), f.text.trim()].filter(Boolean).join('\n') });
  };
  return (
    <>
      <p className="text-sm text-muted">
        HTTPS connections trust the usual public certificate authorities. If your company inspects TLS traffic, or an API uses a private CA, requests fail with a certificate error until TestPion trusts that CA too.
      </p>
      <Toggle checked={!!value.systemCa} onChange={(systemCa) => onChange({ ...value, systemCa })} label="Trust the certificates installed in the operating system (Windows certificate store, macOS keychain, Linux CA bundle)" />
      <Field label="Extra CA certificates (PEM)" hint="One or more -----BEGIN CERTIFICATE----- blocks. Public certificates only: never paste a private key here.">
        <Textarea className="field mono text-xs min-h-36" spellCheck={false} placeholder={'-----BEGIN CERTIFICATE-----\nMIID…\n-----END CERTIFICATE-----'} value={value.extraCa ?? ''} onChange={(e) => onChange({ ...value, extraCa: e.target.value || undefined })} />
      </Field>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => void load()}>
          Add from file…
        </Button>
        {value.extraCa && (
          <Button size="sm" variant="ghost" onClick={() => onChange({ ...value, extraCa: undefined })}>
            Remove all
          </Button>
        )}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {certs.length > 0 && (
        <ul className="text-sm flex flex-col gap-1">
          {certs.map((c, i) => (
            <li key={i} className="flex items-center gap-2">
              <Badge tone={c.expired ? 'bad' : c.ca ? 'ok' : 'warn'}>{c.expired ? 'expired' : c.ca ? 'CA' : 'not a CA'}</Badge>
              <span className="font-medium">{c.subject}</span>
              <span className="text-muted text-xs">issued by {c.issuer} · valid until {new Date(c.validTo).toLocaleDateString()}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted">Applies to requests, OAuth, AI providers, MCP over HTTP, WebSocket and datasets. A request that turns off TLS verification (its Settings tab) ignores this. From the terminal: TESTPION_USE_SYSTEM_CA=1 and TESTPION_CA_FILE=path, or Node's NODE_EXTRA_CA_CERTS.</p>
    </>
  );
}

const CLAUDE_ID = 'claude-app';

/**
 * The AI assistant (explain errors and responses, generate requests, tests and assertions): Claude with
 * the user's own Anthropic API key (checked, then kept in the OS secret store), or a provider of the
 * workspace (e.g. a local model). The key also appears in AI Lab as "Claude (your API key)".
 */
function AssistantSettings({ s, set, providers }: { s: AppSettings; set(p: Partial<AppSettings>): void; providers: ProviderConfig[] }) {
  const [status, setStatus] = useState<{ hasKey: boolean; keyStorage: string; models: Array<{ id: string; name: string }> }>();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => void call<NonNullable<typeof status>>('ai.appKeyStatus').then(setStatus);
  useEffect(load, []);
  const on = !!s.assistantProvider;
  const source: 'claude' | 'workspace' = !s.assistantProvider || s.assistantProvider === CLAUDE_ID ? 'claude' : 'workspace';
  const workspaceProviders = providers.filter((p) => p.id !== CLAUDE_ID);
  const saveKey = async (value: string | null) => {
    setBusy(true);
    try {
      const r = await call<{ hasKey: boolean; settings: AppSettings }>('ai.setAppKey', { key: value });
      setKey('');
      // saving the first key turns the assistant on with Claude
      if (value && !s.assistantProvider) set({ assistantProvider: r.settings.assistantProvider, assistantModel: r.settings.assistantModel });
      useApp.getState().set({ settings: { ...useApp.getState().settings!, assistantProvider: r.settings.assistantProvider, assistantModel: r.settings.assistantModel } });
      useApp.getState().toast(value ? 'API key checked and saved in the secret store' : 'API key removed', 'success');
      load();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const radio = (value: typeof source, title: string, text: string, unavailable?: string) => (
    <label className={unavailable ? 'flex items-start gap-2 opacity-60' : 'flex items-start gap-2 cursor-pointer'}>
      <input
        disabled={!!unavailable}
        type="radio"
        name="assistant-source"
        className="mt-1"
        checked={source === value}
        onChange={() => set(value === 'claude' ? { assistantProvider: CLAUDE_ID, assistantModel: status?.models[0]?.id } : { assistantProvider: workspaceProviders[0]?.id, assistantModel: workspaceProviders[0]?.defaultModel })}
      />
      <span>
        <span className="font-medium">{title}</span>
        <span className="block text-sm text-muted">{text}</span>
        {unavailable && <span className="block text-sm text-muted">{unavailable}</span>}
      </span>
    </label>
  );
  return (
    <>
      <div data-ai-hide>
        <Toggle checked={s.ai?.hidden === true} onChange={(v) => set({ ai: { ...(s.ai ?? {}), hidden: v } })} label="Hide all AI actions" />
      </div>
      <p className="text-sm text-muted -mt-1">
        Removes every AI button, menu item, command and the assistant from the window, whether or not a model is set up. {VIEW_NAME.aiQuality} (testing models), the CLI and the MCP tools are not affected; nothing is deleted. Turn it off to have them back.
      </p>
      <Toggle
        checked={on}
        onChange={(v) => set(v ? { assistantProvider: CLAUDE_ID, assistantModel: s.assistantModel ?? status?.models[0]?.id } : { assistantProvider: undefined, assistantModel: undefined })}
        label="Turn on the AI assistant"
      />
      <p className="text-sm text-muted">
        The assistant explains errors and responses, and drafts requests, GraphQL queries, MCP arguments, assertions and tests. Its answers are always labelled as AI suggestions. Text is sent only when you use an
        AI action, straight to the provider you choose.
      </p>
      {on && (
        <>
          {radio('claude', 'Claude (Anthropic), with your API key', `Anthropic bills your account for what you use. The key also appears in ${VIEW_NAME.aiQuality} as "Claude (your API key)".`)}
          {radio('workspace', 'A provider of this workspace', `A provider set up in ${where(VIEW_NAME.aiQuality, AI_TAB_NAME.providers)}, for example a local Ollama model that works offline.`, workspaceProviders.length ? undefined : 'This workspace has no provider yet.')}
          {source === 'claude' ? (
            <div className="flex flex-col gap-3 pl-6">
              {status?.hasKey ? (
                <p className="text-sm flex items-center gap-2 flex-wrap">
                  <Badge tone="ok">key saved</Badge> in {status.keyStorage}, never in settings or workspace files.
                  <Button size="sm" variant="ghost" disabled={busy} reason="Still checking the key" onClick={() => void saveKey(null)}>
                    Remove key
                  </Button>
                </p>
              ) : (
                <Field label="Anthropic API key" hint="Create one at console.anthropic.com ▸ API keys. TestPion checks it with Anthropic, then keeps it in the OS secret store.">
                  <div className="flex gap-2">
                    <Input type="password" autoComplete="off" spellCheck={false} className="mono flex-1 min-w-[22rem]" placeholder="sk-ant-…" value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && key.trim() && void saveKey(key)} />
                    <Button variant="primary" loading={busy} disabled={!key.trim()} reason="Enter the key first" onClick={() => void saveKey(key)}>
                      {busy ? 'Checking…' : 'Save key'}
                    </Button>
                  </div>
                </Field>
              )}
              <Field label="Model">
                <Select value={s.assistantModel ?? status?.models[0]?.id ?? ''} onChange={(e) => set({ assistantModel: e.target.value })}>
                  {(status?.models ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 pl-6">
              <Field label="Provider">
                <Select value={s.assistantProvider ?? ''} onChange={(e) => set({ assistantProvider: e.target.value, assistantModel: workspaceProviders.find((p) => p.id === e.target.value)?.defaultModel })}>
                  <NamedOptions items={workspaceProviders} />
                </Select>
              </Field>
              <Field label="Model">
                <Input className="mono" value={s.assistantModel ?? ''} onChange={(e) => set({ assistantModel: e.target.value || undefined })} />
              </Field>
            </div>
          )}
          <AiSettingsPanel s={s} set={set} providers={providers} />
          <p className="text-xs text-muted">Save settings to keep the choice of source and model (the API key is saved on its own).</p>
        </>
      )}
    </>
  );
}

