import { sign } from 'node:crypto';
import { ApsError } from '../../errors.js';
import { assertUrlAllowed } from '../../net/policy.js';
import { netFetch } from '../../net/proxy.js';
import { configuredHeaders, postJson } from '../http.js';
import { GeminiProvider } from './gemini.js';

interface ServiceAccount {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** The key of a Vertex provider: a service account's JSON key, an API key, or an access token (`gcloud auth print-access-token`). */
export function vertexCredentials(key: string | undefined): { account: ServiceAccount } | { apiKey: string } | { token: string } | undefined {
  const k = key?.trim();
  if (!k) return undefined;
  if (!k.startsWith('{')) return /^(AIza|AQ\.)/.test(k) ? { apiKey: k } : { token: k };
  let j: Partial<ServiceAccount> & { type?: string };
  try {
    j = JSON.parse(k) as typeof j;
  } catch {
    throw new ApsError('ConfigurationError', 'The Vertex AI key looks like a JSON key file, but it is not valid JSON', {
      suggestions: ['Paste the whole file Google Cloud gave for the service account, from { to }.'],
    });
  }
  if (!j.client_email || !j.private_key)
    throw new ApsError('ConfigurationError', `The Vertex AI key is JSON of the type "${String(j.type ?? 'unknown').slice(0, 40)}", not a service account's key`, {
      suggestions: ['Make a key for a service account (IAM ▸ Service accounts ▸ Keys ▸ JSON), or use an access token from "gcloud auth print-access-token".'],
    });
  return { account: j as ServiceAccount };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/**
 * Gemini models on Google Cloud (Vertex AI): the same API as Gemini's, at the project's own address, for a Google Cloud identity.
 * The base URL names project and region: `https://REGION-aiplatform.googleapis.com/v1/projects/PROJECT/locations/REGION`.
 */
export class VertexProvider extends GeminiProvider {
  private token?: { value: string; until: number };
  private asking?: Promise<string>;

  protected override async headers(): Promise<Record<string, string>> {
    const h: Record<string, string> = {};
    const c = vertexCredentials(this.apiKey);
    if (c && 'apiKey' in c) h['x-goog-api-key'] = c.apiKey;
    else if (c) h.authorization = `Bearer ${'token' in c ? c.token : await this.accessToken(c.account)}`;
    for (const [k, v] of configuredHeaders(this.config)) h[k] = v;
    return h;
  }

  /** A token for the service account, kept until shortly before it ends; calls at the same time ask once. */
  private accessToken(a: ServiceAccount): Promise<string> {
    if (this.token && Date.now() < this.token.until) return Promise.resolve(this.token.value);
    return (this.asking ??= this.askToken(a).finally(() => (this.asking = undefined)));
  }

  private async askToken(a: ServiceAccount): Promise<string> {
    this.redactor?.addSecret(a.private_key);
    const url = a.token_uri || TOKEN_URL;
    // the assertion is a credential: it goes over https only (a local test server aside)
    if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) throw new ApsError('ConfigurationError', 'The token address in the service account key is not an https address');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT', ...(a.private_key_id ? { kid: a.private_key_id } : {}) })}.${b64({ iss: a.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: url, iat: now, exp: now + 3600 })}`;
    let signature: string;
    try {
      signature = sign('sha256', Buffer.from(unsigned), a.private_key).toString('base64url');
    } catch {
      throw new ApsError('ConfigurationError', 'The private key in the service account key cannot be read', { suggestions: ['Paste the JSON file unchanged (its private_key has \\n in it).'] });
    }
    await assertUrlAllowed(url);
    let res: Response;
    try {
      res = await netFetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(),
      });
    } catch (e) {
      throw new ApsError('NetworkError', `Could not reach Google's token service for ${this.config.name}: ${(e as Error & { cause?: { code?: string } }).cause?.code ?? (e as Error).message}`);
    }
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !j.access_token)
      throw new ApsError('AuthenticationError', `Google did not give a token for the service account ${a.client_email}: ${(j.error_description ?? j.error ?? `HTTP ${res.status}`).slice(0, 300)}`, {
        suggestions: ['Check that the key was not deleted or disabled in Google Cloud.', "Check this computer's clock: a token request with a wrong time is refused."],
      });
    this.redactor?.addSecret(j.access_token);
    this.token = { value: j.access_token, until: Date.now() + ((j.expires_in ?? 3600) - 120) * 1000 };
    return j.access_token;
  }

  protected override modelUrl(model: string, method: string): string {
    const base = this.config.baseUrl.replace(/\/+$/, '').replace(/\/publishers\/google(\/models)?$/, '');
    if (!/\/projects\/[^/]+\/locations\/[^/]+$/.test(base) || /YOUR-PROJECT/.test(base))
      throw new ApsError('ConfigurationError', `The base URL of ${this.config.name} does not name a Google Cloud project and region`, {
        suggestions: ['Use https://us-central1-aiplatform.googleapis.com/v1/projects/<project>/locations/us-central1 (with your project and region).'],
      });
    return `${base}/publishers/google/models/${encodeURIComponent(model.replace(/^(publishers\/google\/)?models\//, ''))}:${method}`;
  }

  /** Vertex counts text embeddings by `predict`; the newer Gemini embedding models take one text a call. */
  override async embed(texts: string[], model?: string, signal?: AbortSignal): Promise<number[][]> {
    const m = model ?? this.config.embeddingModel ?? 'text-embedding-005';
    const out: number[][] = [];
    const size = m.startsWith('gemini-embedding') ? 1 : 100;
    for (let i = 0; i < texts.length; i += size) {
      const j = (await postJson(this.modelUrl(m, 'predict'), { instances: texts.slice(i, i + size).map((content) => ({ content })) }, await this.headers(), {
        signal,
        redactor: this.redactor,
        provider: this.config.name,
      })) as {
        predictions?: Array<{ embeddings?: { values?: number[] } }>;
      };
      out.push(...(j.predictions ?? []).map((p) => p.embeddings?.values ?? []));
    }
    return out;
  }
}
