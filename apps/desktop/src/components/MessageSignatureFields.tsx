import type { AuthConfig } from '../types';
import { Field, Input, Select, Toggle } from './ui';

/** The fields of an HTTP message signature (RFC 9421): the key, the parts of the request that are signed, and what the signature says about itself. */
export function MessageSignatureFields({ auth: a, set }: { auth: Extract<AuthConfig, { type: 'httpsig' }>; set(patch: Record<string, unknown>): void }) {
  const shared = a.algorithm === 'hmac-sha256';
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Algorithm">
          <Select data-testid="httpsig-algorithm" value={a.algorithm ?? ''} onChange={(e) => set({ algorithm: e.target.value || undefined })}>
            <option value="">From the key</option>
            <option value="ed25519">Ed25519</option>
            <option value="ecdsa-p256-sha256">ECDSA P-256, SHA-256</option>
            <option value="ecdsa-p384-sha384">ECDSA P-384, SHA-384</option>
            <option value="rsa-pss-sha512">RSA-PSS, SHA-512</option>
            <option value="rsa-v1_5-sha256">RSA v1.5, SHA-256</option>
            <option value="hmac-sha256">HMAC SHA-256 (shared secret)</option>
          </Select>
        </Field>
        <Field label="Key ID" hint={shared ? 'Optional: tells the server which secret was used.' : 'Tells the server which key to check with. Empty: the thumbprint of the public key.'}>
          <Input className="mono" data-testid="httpsig-key-id" value={a.keyId ?? ''} onChange={(e) => set({ keyId: e.target.value || undefined })} />
        </Field>
        {shared ? (
          <Field label="Shared secret" hint="Keep it in a secret variable.">
            <Input className="mono" type="password" data-testid="httpsig-secret" placeholder="{{signingSecret}}" value={a.secret ?? ''} onChange={(e) => set({ secret: e.target.value || undefined })} />
          </Field>
        ) : (
          <Field label="Private key" hint="PEM or JWK. Keep it in a secret variable.">
            <Input className="mono" type="password" data-testid="httpsig-private-key" placeholder="{{signingKey}}" value={a.privateKey ?? ''} onChange={(e) => set({ privateKey: e.target.value || undefined })} />
          </Field>
        )}
        <Field label="Body digest" hint="Sent as Content-Digest and signed with the rest, when there is a body.">
          <Select data-testid="httpsig-digest" value={a.digest ?? 'sha-256'} onChange={(e) => set({ digest: e.target.value === 'sha-256' ? undefined : e.target.value })}>
            <option value="sha-256">SHA-256</option>
            <option value="sha-512">SHA-512</option>
            <option value="none">None</option>
          </Select>
        </Field>
      </div>
      {shared && <Toggle checked={a.secretIsBase64 === true} onChange={(on) => set({ secretIsBase64: on || undefined })} label="The secret is Base64" />}
      <Field label="Signed parts" hint={'Header names, @method, @target-uri, @authority, @scheme, @path, @query, @request-target or @query-param;name="page", separated by commas.'}>
        <Input className="mono" data-testid="httpsig-components" placeholder="@method, @target-uri" value={a.components ?? ''} onChange={(e) => set({ components: e.target.value || undefined })} />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Expires in (s)">
          <Input type="number" min={1} data-testid="httpsig-expires" value={a.expiresInSec ?? ''} onChange={(e) => set({ expiresInSec: e.target.value ? Number(e.target.value) : undefined })} />
        </Field>
        <Field label="Label">
          <Input className="mono" placeholder="sig1" value={a.label ?? ''} onChange={(e) => set({ label: e.target.value || undefined })} />
        </Field>
        <Field label="Tag">
          <Input className="mono" value={a.tag ?? ''} onChange={(e) => set({ tag: e.target.value || undefined })} />
        </Field>
      </div>
      <Toggle checked={a.nonce === true} onChange={(on) => set({ nonce: on || undefined })} label="Add a new nonce to each request" />
      <Toggle checked={a.includeAlg === true} onChange={(on) => set({ includeAlg: on || undefined })} label="Name the algorithm in the signature" />
      <p className="text-xs text-muted">Signed when the request is sent, after scripts changed it. The Headers tab of the response shows the text that was signed.</p>
    </>
  );
}
