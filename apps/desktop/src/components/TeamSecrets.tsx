import { Copy, KeyRound, RefreshCw, Trash2, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { call } from '../api';
import { copyText } from '../lib/clipboard';
import { plural } from '../lib/format';
import { confirmAction, toastError, useApp } from '../store';
import { Button, Callout, Checkbox, Field, Input, Modal } from './ui';

interface TeamStatus {
  exists: boolean;
  key: 'none' | 'ok' | 'wrong' | 'damaged';
  why?: string;
  keyFromEnv: boolean;
  secrets: Array<{ environment?: string; environmentId?: string; key: string; shared: boolean; local: boolean }>;
  leftOver: string[];
}

/**
 * The secret variables of an environment and the team: one line under its table (nothing when it has no secret variable),
 * and the dialog where values are shared (encrypted, in git) and the team key is entered or handed on. `version`: read again
 * when it changes; `onChange`: values can be read now that could not be before.
 */
export function TeamSecrets({ environment, name, version, onChange }: { environment: string; name: string; version: unknown; onChange(): void }) {
  const [s, setS] = useState<TeamStatus>();
  const [open, setOpen] = useState(false);
  const load = () => void call<TeamStatus>('secrets.team', {}).then(setS, () => setS(undefined));
  useEffect(load, [environment, version]);
  const rows = s?.secrets.filter((r) => r.environmentId === environment) ?? [];
  if (!s || !rows.length) return null;
  const shared = rows.filter((r) => r.shared).map((r) => r.key);
  const closed = s.exists && s.key !== 'ok';
  const changed = (next?: TeamStatus) => (next ? setS(next) : load(), onChange());
  return (
    <>
      {closed ? (
        <Callout
          tone="warn"
          data-team-secrets={s.key}
          action={
            s.key === 'damaged' ? undefined : (
              <Button size="sm" icon={<KeyRound size={12} />} onClick={() => setOpen(true)}>
                Enter the team key…
              </Button>
            )
          }
        >
          {shared.length ? `The team shares ${shared.join(', ')}. ` : 'This workspace has team secrets. '}
          {s.why}.
        </Callout>
      ) : (
        <div className="text-xs flex items-center gap-2 flex-wrap bg-panel rounded-md p-2" data-team-secrets={s.exists ? 'ok' : 'off'}>
          <Users size={13} className="shrink-0 text-muted" />
          <span>
            {shared.length ? (
              <>
                Shared with the team, encrypted in git: <span className="mono">{shared.join(', ')}</span>
              </>
            ) : (
              'These secret values are on this computer only.'
            )}
          </span>
          <Button size="sm" className="ml-auto" onClick={() => setOpen(true)}>
            {s.exists ? 'Team secrets…' : 'Share with the team…'}
          </Button>
        </div>
      )}
      {open && <TeamSecretsDialog status={s} environment={environment} name={name} onChanged={changed} onClose={() => setOpen(false)} />}
    </>
  );
}

function TeamSecretsDialog({ status: s, environment, name, onChanged, onClose }: { status: TeamStatus; environment: string; name: string; onChanged(next?: TeamStatus): void; onClose(): void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const copied = (k: string) => copyText(k, 'the team key: give it to your team outside git');
  const start = () => run(async () => (await copied((await call<{ key: string }>('secrets.teamStart', { environment })).key), onChanged()));
  const unlock = () =>
    run(async () => {
      onChanged(await call<TeamStatus>('secrets.teamUnlock', { key }));
      useApp.getState().toast('The team secrets open on this computer now', 'success');
      onClose();
    });
  const rotate = () =>
    run(async () => {
      const yes = await confirmAction({
        title: 'Replace the team key?',
        message: 'Every value is encrypted again under a new key, and everyone enters the new key once. Whoever left may still know the values they could read: change those where they are used too.',
        confirmLabel: 'Replace the key',
      });
      if (!yes) return;
      await copied((await call<{ key: string }>('secrets.teamRotate', {})).key);
      onChanged();
    });
  const rows = s.secrets.filter((r) => r.environmentId === environment);
  const mode = !s.exists ? 'start' : s.key === 'ok' ? 'manage' : 'unlock';
  const main = {
    start: (
      <Button variant="primary" icon={<Users size={13} />} loading={busy} onClick={() => void start()}>
        Share and copy the key
      </Button>
    ),
    unlock: (
      <Button variant="primary" icon={<KeyRound size={13} />} loading={busy} disabled={!key.trim()} reason="Paste the team key first" onClick={() => void unlock()}>
        Use this key
      </Button>
    ),
    manage: (
      <Button variant="primary" onClick={onClose}>
        Done
      </Button>
    ),
  }[mode];
  return (
    <Modal
      title="Team secrets"
      onClose={onClose}
      onSubmit={() => (mode === 'start' ? void start() : mode === 'unlock' ? key.trim() && void unlock() : onClose())}
      busy={busy}
      footer={
        <>
          {mode !== 'manage' && <Button onClick={onClose}>Cancel</Button>}
          {main}
        </>
      }
    >
      <div className="grid gap-3 text-sm" data-team-secrets-dialog={mode}>
        {mode === 'start' && (
          <>
            <p>
              The secret values of {name} are encrypted into <span className="mono">team-secrets.json</span>, which you commit with the workspace. A teammate who pulls it enters the team key once, and
              has the values.
            </p>
            <p className="text-muted">The key is made now and copied. Give it to your team outside git, in a password manager: whoever has it can read every value in the file.</p>
          </>
        )}
        {mode === 'unlock' && (
          <>
            <p>{s.why}.</p>
            <Field label="Team key" hint="Kept in this computer's secret store, never in the workspace">
              <Input type="password" className="mono" placeholder="tpteam_…" value={key} onChange={(e) => setKey(e.target.value)} />
            </Field>
          </>
        )}
        {mode === 'manage' && (
          <>
            <p className="text-muted">
              Ticked values are in <span className="mono">team-secrets.json</span>, encrypted: commit it to pass them on. Earlier commits keep what was shared before.
            </p>
            <div className="border border-line rounded-md">
              {rows.map((r) => (
                <Checkbox
                  key={r.key}
                  className="flex px-2 h-7 text-xs hover:bg-hover"
                  checked={r.shared}
                  disabled={busy || (!r.shared && !r.local)}
                  reason={busy ? 'Working' : 'It has no value on this computer: type it in the environment and save first'}
                  onChange={(on) => void run(async () => onChanged((await call<{ status: TeamStatus }>(on ? 'secrets.teamShare' : 'secrets.teamUnshare', { environment, keys: [r.key] })).status))}
                  label={
                    <>
                      <span className="mono truncate">{r.key}</span>
                      <span className="text-muted ml-auto">
                        {r.shared ? (r.local ? "this computer's own value is used here" : "the team's value") : r.local ? 'on this computer only' : 'no value here'}
                      </span>
                    </>
                  }
                />
              ))}
            </div>
            <div className="flex gap-2 flex-wrap items-center">
              <Button
                size="sm"
                icon={<RefreshCw size={12} />}
                disabled={busy || !rows.some((r) => r.shared && r.local)}
                reason="Nothing shared here has a value of this computer's own"
                title="Put this computer's values of the ticked variables into the file again (after changing one)"
                onClick={() =>
                  void run(async () => onChanged((await call<{ status: TeamStatus }>('secrets.teamShare', { environment, keys: rows.filter((r) => r.shared && r.local).map((r) => r.key) })).status))
                }
              >
                Update from this computer
              </Button>
              <Button size="sm" icon={<Copy size={12} />} loading={busy} onClick={() => void run(async () => copied((await call<{ key: string }>('secrets.teamKey', {})).key))}>
                Copy the team key
              </Button>
              <Button
                size="sm"
                icon={<KeyRound size={12} />}
                disabled={busy || s.keyFromEnv}
                reason="The key comes from TESTPION_TEAM_KEY here"
                title="A new key, for when someone leaves the team"
                onClick={() => void rotate()}
              >
                Replace the key…
              </Button>
              {s.leftOver.length > 0 && (
                <Button
                  size="sm"
                  icon={<Trash2 size={12} />}
                  loading={busy}
                  title={s.leftOver.join(', ')}
                  onClick={() => void run(async () => onChanged((await call<{ status: TeamStatus }>('secrets.teamUnshare', { leftOver: true })).status))}
                >
                  Remove {plural(s.leftOver.length, 'value')} no variable has
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
