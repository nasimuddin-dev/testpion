import { ExternalLink, Search } from 'lucide-react';
import { useState } from 'react';
import type { McpRegistryEntry, McpRegistryOption, McpRegistryPage } from '@testpion/core';
import { asError, call, type NormalizedError } from '../../api';
import { attempt } from '../../store';
import { ErrorPanel } from '../Results';
import { Badge, Button, Input, LinkButton, Modal } from '../ui';

/** Find a public MCP server in the MCP Registry and take it over as a new server (nothing is saved or started here). */
export function RegistryDialog({ onUse, onClose }: { onUse(entry: McpRegistryEntry, option: McpRegistryOption): void; onClose(): void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<NormalizedError>();
  const [found, setFound] = useState<McpRegistryPage & { search: string }>();
  const ready = text.trim().length >= 3;
  const load = async (search: string, cursor?: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const p = await call<McpRegistryPage>('mcp.registry', { search, cursor });
      setFound((f) => ({ ...p, search, servers: cursor && f ? [...f.servers, ...p.servers] : p.servers }));
    } catch (e) {
      setError(asError(e));
    } finally {
      setBusy(false);
    }
  };
  const search = () => ready && !busy && void load(text.trim());
  return (
    <Modal title="Find a server in the MCP Registry" width={720} onClose={onClose} onSubmit={search}>
      <div className="flex flex-col gap-3" data-mcp-registry>
        <div className="flex items-center gap-2">
          <Input className="flex-1" aria-label="Server name" placeholder="A part of the server's name, such as github" value={text} onChange={(e) => setText(e.target.value)} />
          <Button variant="primary" icon={<Search size={13} />} loading={busy} disabled={!ready} reason="Type at least 3 characters" onClick={search}>
            Search
          </Button>
        </div>
        <p className="text-xs text-muted">
          Searches the names in the public registry (registry.modelcontextprotocol.io); only the text you type is sent. Anyone can publish there: read what a server is before you connect to it.
        </p>
        {error && <ErrorPanel error={error} />}
        {found && !error && !found.servers.length && <p className="text-sm text-muted">No server has "{found.search}" in its name.</p>}
        {found?.servers.map((s) => (
          <div key={`${s.name}@${s.version}`} className="border border-line rounded-lg p-3 flex flex-col gap-2" data-registry-server={s.name}>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold">{s.title}</span>
              <span className="text-xs text-muted mono">
                {s.name} {s.version}
              </span>
              {s.status && <Badge tone="warn">{s.status}</Badge>}
              {(s.repository ?? s.website) && (
                <LinkButton className="ml-auto text-xs" onClick={() => void attempt(() => call('app.openExternal', { url: s.repository ?? s.website }))}>
                  <ExternalLink size={11} /> {s.repository ? 'Source' : 'Website'}
                </LinkButton>
              )}
            </div>
            {s.description && <p className="text-sm">{s.description}</p>}
            {s.options.map((o, i) => (
              <div key={i} className="flex items-start gap-2 bg-panel rounded-md p-2">
                <div className="min-w-0 flex-1 text-xs flex flex-col gap-1">
                  <span className="text-muted">{o.label}</span>
                  <span className="mono break-all">{o.target}</span>
                  {!!o.needs.length && <span className="text-muted">To fill in: {o.needs.map((n) => `${n.name}${n.secret ? ' (secret)' : n.required ? '' : ' (optional)'}`).join(', ')}</span>}
                </div>
                <Button size="sm" onClick={() => onUse(s, o)}>
                  Use this
                </Button>
              </div>
            ))}
            {!!s.unsupported.length && <p className="text-xs text-muted">Not set up from here: {s.unsupported.join('; ')}.</p>}
          </div>
        ))}
        {found?.nextCursor && !error && (
          <Button className="self-center" loading={busy} onClick={() => void load(found.search, found.nextCursor)}>
            Show more
          </Button>
        )}
      </div>
    </Modal>
  );
}
