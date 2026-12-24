import { useEffect, useState } from 'react';
import { call } from '../../api';
import { useApp } from '../../store';
import type { McpServerConfig } from '../../types';
import { VarInput } from '../VarInput';
import { Button, Callout, Field, Input, SectionTitle, Select } from '../ui';

type Remote = Extract<McpServerConfig, { url: string }>;
interface SignInState {
  signedIn: boolean;
  issuer?: string;
  scope?: string;
  expiresAt?: string;
  renews?: boolean;
}

/** Shown while the browser has the sign-in page: the app waits for it to come back. */
export function SignInWaiting({ name, onCancel }: { name: string; onCancel(): void }) {
  return (
    <Callout
      data-mcp-signing-in=""
      action={
        <Button size="sm" onClick={onCancel}>
          Cancel
        </Button>
      }
    >
      Sign in to {name} in the browser window that opened. TestPion connects when you are back.
    </Callout>
  );
}

/**
 * The Sign-in part of a remote server's Settings: whether this computer is signed in, and what a server that does not
 * register clients by itself needs. `saved`: the server as it is on disk (the sign-in is kept for that address).
 */
export function SignInSettings({ s, saved, version, onChange, onSignIn, onSignOut }: { s: Remote; saved: boolean; version: number; onChange(s: Remote): void; onSignIn(): void; onSignOut(): void }) {
  const env = useApp((x) => x.environment);
  const [state, setState] = useState<SignInState>();
  useEffect(() => {
    let live = true;
    if (!saved) return setState(undefined);
    call<SignInState>('mcp.signInState', { serverId: s.id, environment: env }).then(
      (r) => live && setState(r),
      () => live && setState(undefined),
    );
    return () => {
      live = false;
    };
  }, [s.id, s.url, env, saved, version]);
  const o = s.oauth ?? {};
  const set = (patch: Partial<NonNullable<Remote['oauth']>>) => {
    const next = Object.fromEntries(Object.entries({ ...o, ...patch }).filter(([, v]) => v !== undefined && v !== '')) as NonNullable<Remote['oauth']>;
    const { oauth: _o, ...rest } = s;
    onChange({ ...rest, ...(Object.keys(next).length ? { oauth: next } : {}) } as Remote);
  };
  const own = (s.headers ?? []).some((h) => h.enabled !== false && h.key.trim().toLowerCase() === 'authorization');
  const machine = o.grant === 'client-credentials';
  return (
    <section className="flex flex-col gap-3" data-mcp-sign-in={state?.signedIn ? 'yes' : 'no'}>
      <SectionTitle>Sign-in</SectionTitle>
      {own ? (
        <p className="text-sm text-muted">This server has an Authorization header above: that is its sign-in.</p>
      ) : (
        <>
          <Field label="How" hint={machine ? 'No person is needed: for a pipeline. The server is given a token for this client id and secret.' : 'When the server asks for a sign-in, Connect offers to open it in the browser. The token stays in the secret store of this computer.'}>
            <Select className="w-72" aria-label="How to sign in" value={o.grant ?? 'browser'} onChange={(e) => set({ grant: e.target.value === 'browser' ? undefined : 'client-credentials' })}>
              <option value="browser">In the browser</option>
              <option value="client-credentials">With a client id and secret</option>
            </Select>
          </Field>
          {!machine && (
            <div className="flex items-center gap-2 text-sm">
              <span className={state?.signedIn ? 'text-ok' : 'text-muted'}>
                {state?.signedIn ? `Signed in${state.issuer ? ` at ${state.issuer.replace(/^https?:\/\//, '').replace(/\/$/, '')}` : ''}${state.renews ? '' : state.expiresAt ? ` until ${new Date(state.expiresAt).toLocaleString()}` : ''}` : 'Not signed in on this computer'}
              </span>
              <Button size="sm" disabled={!saved} reason="Save the server first" onClick={onSignIn}>
                {state?.signedIn ? 'Sign in again' : 'Sign in'}
              </Button>
              {state?.signedIn && (
                <Button size="sm" onClick={onSignOut}>
                  Sign out
                </Button>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Client id" hint={machine ? undefined : 'Only when the authorization server gave you one.'}>
              <VarInput ariaLabel="Client id" value={o.clientId ?? ''} onChange={(clientId) => set({ clientId })} />
            </Field>
            <Field label="Client secret" hint="From a {{secret variable}}.">
              <VarInput ariaLabel="Client secret" value={o.clientSecret ?? ''} onChange={(clientSecret) => set({ clientSecret })} />
            </Field>
            <Field label="Authorization server" hint="Its address (issuer). Needed with a client secret, which goes nowhere else.">
              <VarInput ariaLabel="Authorization server" placeholder="https://login.example.com" value={o.issuer ?? ''} onChange={(issuer) => set({ issuer })} />
            </Field>
            <Field label="Scope" hint="Empty: what the server asks for.">
              <Input aria-label="Scope" className="mono" value={o.scope ?? ''} onChange={(e) => set({ scope: e.target.value })} />
            </Field>
            {!machine && (
              <Field label="Callback URL" hint="Only when the authorization server needs a fixed one. Empty: a free port.">
                <Input aria-label="Callback URL" className="mono" placeholder="http://localhost:8080/callback" value={o.redirectUri ?? ''} onChange={(e) => set({ redirectUri: e.target.value })} />
              </Field>
            )}
          </div>
        </>
      )}
    </section>
  );
}
