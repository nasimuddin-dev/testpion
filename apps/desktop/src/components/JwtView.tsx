import { KeyRound, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { describeExpiry, type DecodedJwt } from '@testpion/shared';
import type { JwtVerification } from '@testpion/core';
import { call } from '../api';
import { useApp } from '../store';
import { collectionOf } from '../lib/var-popover';
import { JsonTree } from './JsonView';
import { VarInput } from './VarInput';
import { Badge, Button } from './ui';

/** What a key can be, in the fields that ask for one (here and in the JWT check). */
export const JWT_KEY_HINT = '{{secret}}, public key, key set address (JWKS) or issuer';

// the key typed last, for the next response of this session (never stored: it may be a secret)
let lastKey = '';

const CLAIM_TIMES = ['iat', 'nbf', 'exp'] as const;

/** The JWTs found in a response: header and claims decoded, with when each expires; `verify` offers to check their signatures. */
export function JwtView({ tokens, verify }: { tokens: DecodedJwt[]; verify?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [key, setKeyText] = useState(lastKey);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, JwtVerification>>({});
  const round = useRef(0);
  const environment = useApp((s) => s.environment);
  const setKey = (k: string) => setKeyText((lastKey = k));
  const ids = tokens.map((t) => t.token).join(' ');
  // another response, key or environment: what was said does not hold for it
  useEffect(() => {
    round.current++;
    setResults({});
    setBusy(false);
  }, [ids, key, environment]);
  const check = async () => {
    if (!key.trim() || busy) return;
    const mine = ++round.current;
    setBusy(true);
    const collectionId = collectionOf(box.current);
    const list = await Promise.all(
      tokens.map(async (t) => [t.token, await call<JwtVerification>('http.verifyJwt', { token: t.token, key, environment, collectionId }).catch((e: unknown) => ({ valid: false, message: e instanceof Error ? e.message : String(e) }))] as const),
    );
    if (mine !== round.current) return;
    setResults(Object.fromEntries(list));
    setBusy(false);
  };
  const issuer = tokens.map((t) => t.payload.iss).find((v): v is string => typeof v === 'string' && /^https?:\/\//.test(v));
  return (
    <div ref={box} className="h-full overflow-auto p-3 flex flex-col gap-3">
      <p className="text-xs text-muted">
        Decoded locally{verify ? '. Give a key to check who signed it' : ', not verified: the signature is not checked (no keys are involved)'}. Add a <b>JWT</b> check to a request's tests to assert claims, expiry and signature.
      </p>
      {verify && (
        <div className="flex flex-wrap items-center gap-2" data-jwt-verify>
          <VarInput className="flex-1 min-w-56" ariaLabel="Key to check the signature" placeholder={JWT_KEY_HINT} value={key} onChange={setKey} onEnter={() => void check()} />
          {issuer && key !== issuer && (
            <Button size="sm" icon={<KeyRound size={13} />} onClick={() => setKey(issuer)} title={`Fill in the issuer the token names: ${issuer}. Check that it is the one you expect: a forged token can name any.`}>
              Use its issuer
            </Button>
          )}
          <Button size="sm" icon={<ShieldCheck size={13} />} disabled={!key.trim() || busy} title={key.trim() ? 'Check the signature with this key' : 'Give a key first'} onClick={() => void check()}>
            {busy ? 'Checking…' : 'Verify signature'}
          </Button>
        </div>
      )}
      {tokens.map((t, i) => {
        const left = t.expiresInSec;
        const v = results[t.token];
        return (
          <section key={i} className="rounded-lg border border-line">
            <header className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line text-sm">
              <KeyRound size={14} className="text-muted" />
              <span className="font-medium">Token {tokens.length > 1 ? i + 1 : ''}</span>
              <Badge>{String(t.header.alg ?? '?')}</Badge>
              {left !== undefined ? <Badge tone={left <= 0 ? 'bad' : left < 300 ? 'warn' : 'ok'}>{describeExpiry(left)}</Badge> : <Badge>no expiry</Badge>}
              {typeof t.payload.sub === 'string' && <span className="text-xs text-muted truncate">sub {t.payload.sub}</span>}
              {v && (
                <Badge tone={v.valid ? 'ok' : 'bad'} className="ml-auto" data-jwt-signature={v.valid ? 'valid' : 'invalid'}>
                  {v.valid ? 'Signature valid' : 'Signature not valid'}
                </Badge>
              )}
            </header>
            {v && <p className={v.valid ? 'px-3 pt-2 text-xs text-muted' : 'px-3 pt-2 text-xs text-bad'}>{v.message}</p>}
            <div className="grid gap-2 p-3 text-xs" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,2fr)' }}>
              <div className="min-w-0">
                <div className="text-muted font-semibold mb-1">Header</div>
                <JsonTree data={t.header} />
              </div>
              <div className="min-w-0">
                <div className="text-muted font-semibold mb-1">Claims</div>
                <JsonTree data={t.payload} />
                <div className="mt-2 flex flex-col gap-0.5 text-muted">
                  {CLAIM_TIMES.filter((k) => typeof t.payload[k] === 'number').map((k) => (
                    <span key={k}>
                      <span className="mono">{k}</span> {new Date((t.payload[k] as number) * 1000).toLocaleString()}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}
